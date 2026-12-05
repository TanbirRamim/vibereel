import type { Event, Timeline } from '../types.js';
import { finalize, isTestCommand, makeEdit, outputLooksFailed, relPath, type RawSession, type TokenMode } from '../normalize.js';

type Json = any;

/**
 * Gemini CLI (packages/core/src/services/chatRecordingService.ts) records each chat under
 * ~/.gemini/tmp/<project>/chats/. Current versions append JSONL to session-<time>-<id>.jsonl:
 *   line 1: { sessionId, projectHash, startTime, lastUpdated, kind, directories }
 *   then:   full MessageRecords (re-appended with the same id whenever they change),
 *           { $set: {...metadata} }, { $rewindTo: id }, { $patch: { id, content, toolCalls, updates, removeIds, orderIds } }
 * Older versions wrote one JSON ConversationRecord: { sessionId, projectHash, startTime, lastUpdated, messages }.
 * MessageRecord: { id, timestamp, type: 'user' | 'gemini' | 'info' | 'error' | 'warning', content, displayContent,
 *   toolCalls, thoughts: [{ subject, description, timestamp }], tokens: { input, output, cached, thoughts, tool, total }, model }
 */

/** Rebuild the conversation the same way Gemini CLI's JSONL loader does. */
export function loadGeminiRecord(raw: string): Json {
  try {
    const d = JSON.parse(raw);
    if (Array.isArray(d)) return { messages: d };
    if (d && Array.isArray(d.messages)) return d;
  } catch { /* JSONL */ }
  let meta: Json = {};
  const msgs = new Map<string, Json>();
  const patch = (p: Json) => {
    const m = msgs.get(p?.id);
    if (!m) return;
    if (p.content !== undefined) m.content = p.content;
    for (const tp of Array.isArray(p.toolCalls) ? p.toolCalls : []) {
      const tc = (m.toolCalls ?? []).find((t: Json) => t.id === tp.id);
      if (tc && 'result' in tp) tc.result = tp.result;
    }
  };
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let r: Json;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object') continue;
    if (typeof r.$rewindTo === 'string') {
      const ids = [...msgs.keys()], i = ids.indexOf(r.$rewindTo);
      if (i === -1) msgs.clear(); else for (const id of ids.slice(i)) msgs.delete(id);
    } else if (r.$patch && typeof r.$patch === 'object') {
      const p = r.$patch;
      if (typeof p.id === 'string') patch(p);
      for (const u of Array.isArray(p.updates) ? p.updates : []) patch(u);
      for (const id of Array.isArray(p.removeIds) ? p.removeIds : []) msgs.delete(id);
      if (Array.isArray(p.orderIds)) {
        const ordered = p.orderIds.filter((id: Json) => msgs.has(id)).map((id: string) => [id, msgs.get(id)] as const);
        const keep = new Set(ordered.map(([id]: readonly [string, Json]) => id));
        const rest = [...msgs].filter(([id]) => !keep.has(id));
        msgs.clear();
        for (const [id, m] of [...rest, ...ordered]) msgs.set(id, m);
      }
    } else if (typeof r.id === 'string') {
      msgs.set(r.id, r);
    } else if (r.$set && typeof r.$set === 'object') {
      if (Array.isArray(r.$set.messages)) { msgs.clear(); for (const m of r.$set.messages) if (typeof m?.id === 'string') msgs.set(m.id, m); }
      const { messages: _m, ...rest } = r.$set;
      meta = { ...meta, ...rest };
    } else if (typeof r.sessionId === 'string' && typeof r.projectHash === 'string') {
      const { messages, ...rest } = r;
      meta = { ...meta, ...rest };
      for (const m of Array.isArray(messages) ? messages : []) if (typeof m?.id === 'string') msgs.set(m.id, m);
    }
  }
  return { ...meta, messages: [...msgs.values()] };
}

function text(c: Json): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (typeof x === 'string' ? x : x?.text ?? '')).join('');
  if (c && typeof c.text === 'string') return c.text;
  return '';
}

/** Tool results are stored as functionResponse parts; dig the output string out. */
function resultText(r: Json): string {
  if (r == null) return '';
  if (typeof r === 'string') return r;
  if (Array.isArray(r)) return r.map(resultText).filter(Boolean).join('\n');
  if (r.functionResponse) return resultText(r.functionResponse.response);
  if (typeof r.output === 'string') return r.output;
  if (typeof r.error === 'string') return r.error;
  if (typeof r.text === 'string') return r.text;
  if (typeof r.llmContent === 'string') return r.llmContent;
  return '';
}

/** run_shell_command output looks like "Command: ...\nDirectory: ...\nOutput: ...\nError: ...\nExit Code: 1" */
export function cleanShellOutput(raw: string): { text: string; ok?: boolean } {
  let ok: boolean | undefined;
  const exit = raw.match(/^Exit Code:\s*(\S+)/m);
  if (exit) ok = exit[1] === '0' || exit[1] === '(none)';
  const out = raw.match(/^Output:[ \t]?([\s\S]*?)(?=^(?:Error|Exit Code|Signal|Background PIDs|Process Group PGID):|$(?![\s\S]))/m);
  let body = out ? out[1] : raw;
  if (/^\(empty\)\s*$/.test(body)) body = '';
  const err = raw.match(/^Error:[ \t]?([\s\S]*?)(?=^(?:Exit Code|Signal|Background PIDs|Process Group PGID):|$(?![\s\S]))/m);
  if (err && !/^\(none\)\s*$/.test(err[1])) { body = `${body}\n${err[1]}`; ok ??= false; }
  return { text: body.trim(), ok };
}

function editStartLine(resultDisplay: Json, oldString: string): number | undefined {
  if (!resultDisplay || typeof resultDisplay !== 'object') return undefined;
  if (typeof resultDisplay.originalContent === 'string' && oldString) {
    const i = resultDisplay.originalContent.indexOf(oldString);
    if (i >= 0) return resultDisplay.originalContent.slice(0, i).split('\n').length;
  }
  if (typeof resultDisplay.fileDiff === 'string') {
    // Walk every hunk, tracking the old-file line number. Prefer the first removed
    // line that matches old_string, so a hunk with an earlier unrelated change
    // (or several hunks) still points at the right spot.
    const first = oldString.split(/\r?\n/)[0];
    let line = 0;
    let firstChange: number | undefined;
    for (const raw of resultDisplay.fileDiff.split('\n')) {
      const l = raw.replace(/\r$/, '');
      const m = l.match(/^@@ -(\d+)/);
      if (m) { line = Number(m[1]); continue; }
      if (line <= 0 || l.startsWith('---') || l.startsWith('+++')) continue;
      if (l.startsWith('-')) {
        if (first && l.slice(1) === first) return line;
        firstChange ??= line;
        line++;
      } else if (l.startsWith('+')) {
        firstChange ??= line;
      } else if (l.startsWith(' ')) {
        line++;
      }
    }
    if (firstChange !== undefined) return firstChange;
  }
  return undefined;
}

function toolEvents(call: Json, at: number, cwd?: string): Event[] {
  const a = call.args ?? {};
  const name: string = call.name ?? '';
  const file = a.file_path ?? a.absolute_path ?? a.path;
  const failed = call.status === 'error' || call.status === 'cancelled';
  switch (name) {
    case 'run_shell_command': {
      const cmd = String(a.command ?? '');
      const { text: out, ok } = cleanShellOutput(resultText(call.result) || String(call.resultDisplay ?? ''));
      const isTest = isTestCommand(cmd);
      return [{ kind: 'command', at, command: cmd, output: out ? out.split('\n') : [], isTest, exitOk: failed ? false : ok ?? !(isTest && outputLooksFailed(out)) }];
    }
    case 'replace':
    case 'edit': {
      if (failed || !file) return [];
      const oldStr = String(a.old_string ?? '');
      const ev = makeEdit(at, relPath(file, cwd), oldStr, String(a.new_string ?? ''));
      const startLine = editStartLine(call.resultDisplay, oldStr);
      if (startLine !== undefined && ev.kind === 'edit') ev.startLine = startLine;
      return [ev];
    }
    case 'write_file':
      if (failed || !file) return [];
      return [makeEdit(at, relPath(file, cwd), null, String(a.content ?? ''))];
    case 'read_file':
      return file ? [{ kind: 'read', at, path: relPath(file, cwd) }] : [];
    case 'read_many_files':
      return (a.paths ?? a.include ?? []).map((p: string) => ({ kind: 'read', at, path: relPath(String(p), cwd) }));
    case 'search_file_content':
    case 'grep':
    case 'glob':
      return [{ kind: 'search', at, query: String(a.pattern ?? ''), path: a.path ? relPath(a.path, cwd) : undefined }];
    case 'google_web_search':
      return [{ kind: 'tool', at, name: 'web', detail: String(a.query ?? '') }];
    case 'web_fetch':
      return [{ kind: 'tool', at, name: 'web', detail: String(a.prompt ?? a.url ?? '').slice(0, 120) }];
    case 'list_directory':
      return [{ kind: 'tool', at, name: 'ls', detail: a.path ? relPath(a.path, cwd) : '' }];
    default:
      return name ? [{ kind: 'tool', at, name, detail: '' }] : [];
  }
}

export function parseGemini(json: string, idHint = 'session', cwdHint?: string, options?: { tokens?: TokenMode }): Timeline {
  const d = loadGeminiRecord(json);
  const messages: Json[] = d.messages;
  if (!Array.isArray(messages) || !messages.length) throw new Error('No Gemini CLI messages found in this file.');
  const cwd: string | undefined = cwdHint;
  const sessionId = String(d.sessionId ?? idHint);

  const stamps = messages.map((m) => Date.parse(m.timestamp)).filter(Number.isFinite);
  const begin = Date.parse(d.startTime);
  const start = Number.isFinite(begin) ? Math.min(begin, ...stamps) : stamps.length ? Math.min(...stamps) : NaN;
  if (!Number.isFinite(start)) throw new Error('No timestamps found in this Gemini CLI session.');
  const last = Date.parse(d.lastUpdated);
  const end = Math.max(start, ...stamps, Number.isFinite(last) ? last : start);

  const events: Event[] = [];
  const usage: RawSession['usage'] = [];
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let model: string | undefined;

  for (const m of messages) {
    const ts = Date.parse(m.timestamp);
    const at = Number.isFinite(ts) ? ts - start : 0;
    const body = text(m.type === 'user' && m.displayContent != null ? m.displayContent : m.content).trim();
    if (m.type === 'user') {
      if (body && !body.startsWith('/')) events.push({ kind: 'prompt', at, text: body });
      continue;
    }
    if (m.type !== 'gemini') continue;
    if (m.model) model = m.model;
    const thoughts = (m.thoughts ?? []).map((t: Json) => [t.subject, t.description].filter(Boolean).join(': ')).filter(Boolean).join('\n').trim();
    if (thoughts) events.push({ kind: 'thinking', at, text: thoughts });
    for (const call of m.toolCalls ?? []) {
      const cts = Date.parse(call.timestamp);
      events.push(...toolEvents(call, Number.isFinite(cts) ? Math.max(0, cts - start) : at, cwd));
    }
    if (body) events.push({ kind: 'message', at, text: body });
    const t = m.tokens;
    if (t) {
      const cached = t.cached ?? 0;
      total.input += Math.max(0, (t.input ?? 0) - cached);
      total.cacheRead += cached;
      total.output += (t.output ?? 0) + (t.thoughts ?? 0);
      usage.push({ at, total: { ...total } });
    }
  }
  return finalize({ source: 'gemini', sessionId, cwd, model, startedAt: start, endedAt: end, events, usage }, options);
}
