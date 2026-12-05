import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseClaude } from '../src/parsers/claude';
import { diskLookup, parseCodex, patchToEdits } from '../src/parsers/codex';
import { cleanShellOutput, parseGemini } from '../src/parsers/gemini';
import { build, parseSession } from '../src/index';
import { storyboard } from '../src/storyboard';
import { geminiProjectHash, geminiRoot, geminiSessions, sessionsForCwd } from '../src/sessions';
import os from 'node:os';
import path from 'node:path';
import { isTestCommand, lineDiff, makeTitle, tokenCount } from '../src/normalize';

const demo = fs.readFileSync(new URL('../fixtures/demo-dark-mode.jsonl', import.meta.url), 'utf8');
const codex = fs.readFileSync(new URL('../fixtures/codex-sample.jsonl', import.meta.url), 'utf8');
const gemini = fs.readFileSync(new URL('../fixtures/gemini-sample.json', import.meta.url), 'utf8');
const geminiJsonl = fs.readFileSync(new URL('../fixtures/gemini-sample.jsonl', import.meta.url), 'utf8');

describe('claude parser', () => {
  const tl = parseClaude(demo);
  it('reads the prompt, project and model', () => {
    expect(tl.source).toBe('claude');
    expect(tl.project).toBe('todo-app');
    expect(tl.events[0]).toMatchObject({ kind: 'prompt' });
    expect(tl.stats.model).toBe('claude-opus-4-6');
    expect(tl.title).toBe('Add a dark mode to the todo app.');
  });
  it('turns Edit/Write into diffs with relative paths', () => {
    const edits = tl.events.filter((e) => e.kind === 'edit');
    expect(edits.map((e) => e.kind === 'edit' && e.path)).toContain('src/hooks/useTheme.ts');
    const created = edits.find((e) => e.kind === 'edit' && e.path === 'src/hooks/useTheme.ts')!;
    expect(created.kind === 'edit' && created.created && created.removed === 0).toBe(true);
  });
  it('detects the red -> green test run', () => {
    const tests = tl.events.filter((e) => e.kind === 'command' && e.isTest);
    expect(tests.map((e) => e.kind === 'command' && e.testState)).toEqual(['fail', 'pass']);
    expect(tests[1].kind === 'command' && tests[1].redToGreen).toBe(true);
  });
  it('turns TodoWrite into a plan and strips line numbers from reads', () => {
    expect(tl.events.find((e) => e.kind === 'thinking')).toBeTruthy();
    const read = tl.events.find((e) => e.kind === 'read');
    expect(read?.kind === 'read' && read.preview?.[0]).toBe("import { Header } from './components/Header';");
  });
  it('sums usage once per message id and estimates cost', () => {
    expect(tl.stats.tokens).toBeGreaterThan(50_000);
    expect(tl.stats.costUsd).toBeGreaterThan(0.5);
    expect(tl.stats.durationMs).toBe(47.2 * 60000);
    expect(tl.tokensAt.length).toBe(tl.events.length);
  });
  it('skips meta, sidechain and tool-result-only user lines', () => {
    const extra = [
      { type: 'user', isMeta: true, timestamp: '2026-10-08T09:12:05Z', message: { role: 'user', content: 'meta' } },
      { type: 'user', isSidechain: true, timestamp: '2026-10-08T09:12:05Z', message: { role: 'user', content: 'side' } },
      { type: 'user', timestamp: '2026-10-08T09:12:05Z', message: { role: 'user', content: '<command-name>/review</command-name><command-args>auth</command-args>' } },
      'not json',
    ].map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n');
    const t = parseClaude(demo + extra);
    const prompts = t.events.filter((e) => e.kind === 'prompt').map((e) => e.kind === 'prompt' && e.text);
    expect(prompts).toContain('/review auth');
    expect(prompts).not.toContain('meta');
    expect(prompts).not.toContain('side');
  });
  it('throws on files with no messages', () => {
    expect(() => parseClaude('{"type":"summary"}\n')).toThrow();
  });
  it('uses structuredPatch oldStart for edit line numbers and falls back when absent', () => {
    const record = (o: object) => JSON.stringify({ cwd: '/work/app', sessionId: 'line-number-test', ...o });
    const editLog = (withPatch: boolean) => [
      record({ type: 'user', timestamp: '2026-10-27T09:00:00.000Z', message: { role: 'user', content: 'Change a line' } }),
      record({ type: 'assistant', timestamp: '2026-10-27T09:00:01.000Z', message: { id: 'm1', usage: { input_tokens: 1, output_tokens: 1 }, content: [
        { type: 'tool_use', id: 'edit-1', name: 'Edit', input: { file_path: '/work/app/src/example.ts', old_string: 'const before = 1;', new_string: 'const after = 2;' } },
      ] } }),
      record({ type: 'user', timestamp: '2026-10-27T09:00:02.000Z', toolUseResult: {
        type: 'update', originalFile: 'const before = 1;', content: 'const after = 2;',
        ...(withPatch ? { structuredPatch: [{ oldStart: 120, oldLines: 1, newStart: 120, newLines: 1, lines: ['-const before = 1;', '+const after = 2;'] }] } : {}),
      }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'edit-1', content: 'Updated' }] } }),
    ].join('\n');

    const withOffset = parseClaude(editLog(true)).events.find((e) => e.kind === 'edit');
    expect(withOffset).toMatchObject({ kind: 'edit', startLine: 120 });

    const legacy = parseClaude(editLog(false)).events.find((e) => e.kind === 'edit');
    expect(legacy).toMatchObject({ kind: 'edit' });
    expect(legacy?.kind === 'edit' && legacy.startLine).toBeUndefined();
  });
  it('finds the edit start line exactly and ignores hunk context', () => {
    const record = (o: object) => JSON.stringify({ cwd: '/work/app', sessionId: 'line-number-test', ...o });
    const editLog = (tool: string, input: object, result: object) => [
      record({ type: 'user', timestamp: '2026-10-27T09:00:00.000Z', message: { role: 'user', content: 'Change a line' } }),
      record({ type: 'assistant', timestamp: '2026-10-27T09:00:01.000Z', message: { id: 'm1', usage: { input_tokens: 1, output_tokens: 1 }, content: [
        { type: 'tool_use', id: 'edit-1', name: tool, input: { file_path: '/work/app/a.ts', ...input } },
      ] } }),
      record({ type: 'user', timestamp: '2026-10-27T09:00:02.000Z', toolUseResult: result,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'edit-1', content: 'Updated' }] } }),
    ].join('\n');
    const startOf = (log: string) => {
      const ev = parseClaude(log).events.find((e) => e.kind === 'edit');
      return ev?.kind === 'edit' ? ev.startLine : 'missing';
    };
    const file = ['one', 'two', 'three', 'four', 'five', 'six'].join('\n');
    const patch = [{ oldStart: 2, oldLines: 4, newStart: 2, newLines: 4, lines: [' two', ' three', ' four', '-five', '+FIVE'] }];

    // oldString found in the original file wins
    expect(startOf(editLog('Edit', { old_string: 'four\nfive', new_string: 'four\nFIVE' },
      { type: 'update', oldString: 'four\nfive', originalFile: file, structuredPatch: patch }))).toBe(4);
    // without it, skip the hunk's leading context lines
    expect(startOf(editLog('Edit', { old_string: 'five', new_string: 'FIVE' }, { structuredPatch: patch }))).toBe(5);
    // a Write over an existing file diffs the whole file, so it keeps line 1
    expect(startOf(editLog('Write', { content: 'new' }, { type: 'update', originalFile: file, content: 'new', structuredPatch: patch }))).toBeUndefined();
  });
});

describe('claude subagents', () => {
  const rec = (o: object) => JSON.stringify({ cwd: '/w', sessionId: 's', ...o });
  const jsonl = [
    rec({ type: 'user', timestamp: '2026-10-08T09:00:00Z', message: { role: 'user', content: 'Audit the repo' } }),
    rec({ type: 'assistant', timestamp: '2026-10-08T09:00:05Z', message: { id: 'm1', model: 'claude-x', usage: { input_tokens: 100, output_tokens: 10 }, content: [
      { type: 'tool_use', id: 't1', name: 'Task', input: { description: 'Find dead code', prompt: 'Look for unused exports\nin src', subagent_type: 'Explore' } },
    ] } }),
    rec({ type: 'user', isSidechain: true, timestamp: '2026-10-08T09:00:06Z', message: { role: 'user', content: 'Look for unused exports' } }),
    rec({ type: 'assistant', isSidechain: true, timestamp: '2026-10-08T09:00:08Z', message: { id: 'side1', usage: { input_tokens: 5000, output_tokens: 500 }, content: [{ type: 'text', text: 'side work' }] } }),
    rec({ type: 'user', timestamp: '2026-10-08T09:01:00Z', toolUseResult: { status: 'completed', content: [{ type: 'text', text: 'Two unused exports in src/a.ts' }], totalToolUseCount: 7 },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Two unused exports in src/a.ts' }] }] } }),
  ].join('\n');
  const t = parseClaude(jsonl);
  it('turns a Task call into a subagent event with its result and tool count', () => {
    const sub = t.events.find((e) => e.kind === 'subagent');
    expect(sub).toMatchObject({ kind: 'subagent', agent: 'Explore', task: 'Find dead code', text: 'Two unused exports in src/a.ts', tools: 7 });
    expect(t.events.some((e) => e.kind === 'message' && e.text === 'side work')).toBe(false);
  });
  it('counts subagent tokens once (sidechain usage is not added)', () => {
    expect(t.stats.usage.input).toBe(100);
  });
  it('gets a scene in the film', () => {
    expect(storyboard(t).scenes.some((s) => s.kind === 'subagent')).toBe(true);
  });
});

describe('codex parser', () => {
  const tl = parseCodex(codex);
  it('reads meta, skips environment context', () => {
    expect(tl.source).toBe('codex');
    expect(tl.project).toBe('api');
    expect(tl.stats.model).toBe('gpt-5-codex');
    const prompts = tl.events.filter((e) => e.kind === 'prompt');
    expect(prompts).toHaveLength(1);
  });
  it('handles exec_command, shell and apply_patch inside JS', () => {
    const cmds = tl.events.filter((e) => e.kind === 'command');
    expect(cmds.map((c) => c.kind === 'command' && c.command)).toEqual(['pytest -q', 'pytest -q']);
    expect(cmds.map((c) => c.kind === 'command' && c.testState)).toEqual(['fail', 'pass']);
    expect(cmds[1].kind === 'command' && cmds[1].redToGreen).toBe(true);
    expect(cmds[0].kind === 'command' && cmds[0].output.join('\n')).not.toMatch(/Wall time/);
    const edits = tl.events.filter((e) => e.kind === 'edit');
    expect(edits.map((e) => e.kind === 'edit' && e.path)).toEqual(['app/page.py', 'tests/test_edge.py']);
  });
  it('uses reasoning summaries and token_count totals', () => {
    expect(tl.events.find((e) => e.kind === 'thinking')).toMatchObject({ text: 'Looking at pagination first' });
    expect(tl.stats.usage.cacheRead).toBe(40000);
    expect(tl.stats.usage.input).toBe(12000);
  });
  it('auto-detects the source', () => {
    expect(parseSession(codex, 'rollout-x.jsonl').source).toBe('codex');
    expect(parseSession(demo, 'abc.jsonl').source).toBe('claude');
  });
  it('parses patches with moves and deletes', () => {
    const ev = patchToEdits('*** Begin Patch\n*** Delete File: a.txt\n*** Update File: b.txt\n*** Move to: c.txt\n@@\n-x\n+y\n*** End Patch', 0);
    expect(ev[0]).toMatchObject({ kind: 'tool', name: 'delete' });
    expect(ev[1]).toMatchObject({ kind: 'edit', path: 'c.txt', added: 1, removed: 1 });
  });
});

describe('codex edit line numbers', () => {
  const patch = (body: string) => `*** Begin Patch\n*** Update File: a.txt\n@@\n${body}\n*** End Patch`;
  const diskFor = (dir: string) => diskLookup(dir);

  it('sets startLine from the file on disk when the first new line appears once', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibereel-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nnew line\nthree\n');
    const ev = patchToEdits(patch('-old line\n+new line'), 0, dir, diskFor(dir));
    expect(ev[0]).toMatchObject({ kind: 'edit', path: 'a.txt', startLine: 3 });
  });
  it('leaves startLine unset when the text shows up more than once', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibereel-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'new line\nmiddle\nnew line\n');
    const ev = patchToEdits(patch('-old line\n+new line'), 0, dir, diskFor(dir));
    expect(ev[0].kind === 'edit' && ev[0].startLine).toBeUndefined();
  });
  it('falls back to the whole block when the first line repeats or is blank', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibereel-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), '}\nfoo()\n}\nbar()\n\nbaz()\n');
    const repeated = patchToEdits(patch(' }\n-old()\n+bar()'), 0, dir, diskFor(dir))[0];
    expect(repeated).toMatchObject({ kind: 'edit', startLine: 3 });
    const blank = patchToEdits(patch(' \n-old()\n+baz()'), 0, dir, diskFor(dir))[0];
    expect(blank).toMatchObject({ kind: 'edit', startLine: 5 });
    const both = patchToEdits(patch(' }'), 0, dir, diskFor(dir))[0];
    expect(both.kind === 'edit' && both.startLine).toBeUndefined();
  });
  it('leaves startLine unset when the line is missing or the file is gone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibereel-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'something else\n');
    const missing = patchToEdits(patch('-old\n+new line'), 0, dir, diskFor(dir))[0];
    expect(missing.kind === 'edit' && missing.startLine).toBeUndefined();
    const gone = patchToEdits(patch('-old\n+new line'), 0, path.join(dir, 'nope'), diskLookup(path.join(dir, 'nope')))[0];
    expect(gone.kind === 'edit' && gone.startLine).toBeUndefined();
  });
  it('does not look anything up for a created file or without a lookup', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibereel-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'new line\n');
    const created = patchToEdits('*** Begin Patch\n*** Add File: a.txt\n+new line\n*** End Patch', 0, dir, diskFor(dir))[0];
    expect(created.kind === 'edit' && created.startLine).toBeUndefined();
    const none = patchToEdits(patch('-old\n+new line'), 0, dir)[0];
    expect(none.kind === 'edit' && none.startLine).toBeUndefined();
  });
});

describe('gemini parser', () => {
  const tl = parseGemini(gemini, 'x', '/Users/dev/blog');
  it('reads the prompt, model and session id', () => {
    expect(tl.source).toBe('gemini');
    expect(tl.sessionId).toBe('9f2c1a7e-4b3d-4e8a-b1c2-0d5e6f7a8b9c');
    expect(tl.project).toBe('blog');
    expect(tl.stats.model).toBe('gemini-2.5-pro');
    expect(tl.events[0]).toMatchObject({ kind: 'prompt' });
    expect(tl.stats.durationMs).toBe(390_000);
  });
  it('maps shell commands and tracks red to green', () => {
    const cmds = tl.events.filter((e) => e.kind === 'command');
    expect(cmds.map((c) => c.kind === 'command' && c.testState)).toEqual(['fail', 'pass']);
    expect(cmds[1].kind === 'command' && cmds[1].redToGreen).toBe(true);
    expect(cmds[0].kind === 'command' && cmds[0].output.join('\n')).not.toMatch(/Exit Code|Directory/);
  });
  it('turns replace/write_file into diffs and skips failed edits', () => {
    const edits = tl.events.filter((e) => e.kind === 'edit');
    expect(edits.map((e) => e.kind === 'edit' && e.path)).toEqual(['src/slug.ts', 'test/accents.test.ts']);
    expect(edits[1]).toMatchObject({ created: true, added: 2 });
    expect(tl.events.find((e) => e.kind === 'read')).toMatchObject({ path: 'src/slug.ts' });
    expect(tl.events.find((e) => e.kind === 'search')).toMatchObject({ query: 'slugify\\(' });
  });
  it('sums per-message tokens, thoughts and the final reply', () => {
    expect(tl.stats.usage).toEqual({ input: 14000, cacheRead: 24000, cacheWrite: 0, output: 1300 });
    expect(tl.stats.costUsd).toBeGreaterThan(0);
    expect(tl.events.find((e) => e.kind === 'thinking')).toMatchObject({ text: 'Finding the helper: Look at src/slug.ts first' });
    expect(tl.events.at(-1)).toMatchObject({ kind: 'message', final: true });
  });
  it('auto-detects Gemini files', () => {
    expect(parseSession(gemini, 'session-2026.json').source).toBe('gemini');
  });
  it('auto-detects Gemini JSONL files', () => {
    expect(parseSession(geminiJsonl, 'session-2026-10-20T09-00-9f2c1a7e.jsonl').source).toBe('gemini');
  });
  it('replays the JSONL log (re-appended messages, $patch, $rewindTo, $set) to the same timeline', () => {
    const j = parseGemini(geminiJsonl, 'x', '/Users/dev/blog');
    expect(j.events).toEqual(tl.events);
    expect(j.stats).toEqual(tl.stats);
    expect(j.events.some((e) => e.kind === 'message' && e.text.includes('rewrite the whole file'))).toBe(false);
  });
  it('works without token data', () => {
    const t = parseGemini(JSON.stringify({ sessionId: 's', messages: [{ type: 'user', timestamp: '2026-01-01T00:00:00Z', content: 'hi' }] }));
    expect(t.stats.tokens).toBe(0);
  });
  it('cleans shell output', () => {
    expect(cleanShellOutput('Command: ls\nOutput: (empty)\nError: (none)\nExit Code: 0')).toEqual({ text: '', ok: true });
    expect(cleanShellOutput('Command: x\nOutput: \nError: boom\nExit Code: 2').ok).toBe(false);
  });
  it('sets startLine on replace from resultDisplay.originalContent or fileDiff', () => {
    const rec = {
      sessionId: 's-lines',
      messages: [
        { type: 'user', timestamp: '2026-01-01T00:00:00Z', content: 'fix it' },
        {
          type: 'gemini',
          timestamp: '2026-01-01T00:00:05Z',
          toolCalls: [
            {
              name: 'replace',
              args: { file_path: 'src/a.ts', old_string: 'const x = 1;', new_string: 'const x = 2;' },
              resultDisplay: {
                originalContent: 'line1\nline2\nline3\nconst x = 1;\nline5\n',
              },
            },
            {
              name: 'replace',
              args: { file_path: 'src/b.ts', old_string: 'oldVal', new_string: 'newVal' },
              resultDisplay: {
                fileDiff: '--- a/src/b.ts\n+++ b/src/b.ts\n@@ -12,5 +12,5 @@\n ctx1\n ctx2\n-oldVal\n+newVal\n ctx3\n',
              },
            },
          ],
        },
      ],
    };
    const parsed = parseGemini(JSON.stringify(rec));
    const edits = parsed.events.filter((e) => e.kind === 'edit');
    expect(edits).toHaveLength(2);
    expect(edits[0].kind === 'edit' && edits[0].startLine).toBe(4);
    expect(edits[1].kind === 'edit' && edits[1].startLine).toBe(14);
  });
  it('picks the hunk line that matches old_string when the diff has several changes', () => {
    const diff = '--- a/c.ts\n+++ b/c.ts\n@@ -3,3 +3,3 @@\n ctx\n-other\n+changed\n ctx\n@@ -20,3 +20,3 @@\n ctx\n-target();\n+target(1);\n ctx\n';
    const rec = {
      sessionId: 's-hunks',
      messages: [
        { type: 'user', timestamp: '2026-01-01T00:00:00Z', content: 'fix it' },
        {
          type: 'gemini',
          timestamp: '2026-01-01T00:00:05Z',
          toolCalls: [
            { name: 'replace', args: { file_path: 'c.ts', old_string: 'target();', new_string: 'target(1);' }, resultDisplay: { fileDiff: diff } },
            { name: 'replace', args: { file_path: 'd.ts', old_string: 'x', new_string: 'y' }, resultDisplay: { fileDiff: 'no hunks here' } },
          ],
        },
      ],
    };
    const edits = parseGemini(JSON.stringify(rec)).events.filter((e) => e.kind === 'edit');
    expect(edits[0].kind === 'edit' && edits[0].startLine).toBe(21);
    expect(edits[1].kind === 'edit' && edits[1].startLine).toBeUndefined();
  });
  it('finds sessions for a folder by its .project_root marker', () => {
    const all = [{ source: 'gemini' as const, id: '1', file: '/h/.gemini/tmp/blog/chats/session-1.jsonl', mtime: 1, size: 1, cwd: '/Users/dev/blog' }];
    expect(sessionsForCwd('/Users/dev/blog', all)).toHaveLength(1);
    expect(sessionsForCwd('/Users/other/blog', all)).toHaveLength(0);
  });
  it('scans <GEMINI_CLI_HOME>/.gemini/tmp for .json and .jsonl chats, skipping subagents', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-gem-'));
    const prev = process.env.GEMINI_CLI_HOME;
    process.env.GEMINI_CLI_HOME = home;
    try {
      const root = geminiRoot();
      expect(root).toBe(path.join(home, '.gemini', 'tmp'));
      fs.mkdirSync(path.join(root, 'blog', 'chats', 'parent'), { recursive: true });
      fs.writeFileSync(path.join(root, 'blog', '.project_root'), '/Users/dev/blog');
      fs.writeFileSync(path.join(root, 'blog', 'chats', 'session-2026-10-20T09-00-9f2c1a7e.jsonl'), geminiJsonl);
      fs.writeFileSync(path.join(root, 'blog', 'chats', 'parent', 'sub.jsonl'), geminiJsonl);
      fs.mkdirSync(path.join(root, 'abc123', 'chats'), { recursive: true });
      fs.writeFileSync(path.join(root, 'abc123', 'chats', 'session-old.json'), gemini);
      const found = geminiSessions().sort((a, b) => a.file.localeCompare(b.file));
      expect(found).toHaveLength(2);
      expect(found.map((s) => s.cwd)).toEqual([undefined, '/Users/dev/blog']);
    } finally {
      if (prev === undefined) delete process.env.GEMINI_CLI_HOME; else process.env.GEMINI_CLI_HOME = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  it('finds sessions for a folder by legacy project hash', () => {
    const f = `/h/.gemini/tmp/${geminiProjectHash('/Users/dev/blog')}/chats/session-1.json`;
    const all = [{ source: 'gemini' as const, id: '1', file: f, mtime: 1, size: 1 }];
    expect(sessionsForCwd('/Users/dev/blog', all)).toHaveLength(1);
    expect(sessionsForCwd('/Users/dev/other', all)).toHaveLength(0);
  });
});

describe('helpers', () => {
  it('diffs lines', () => {
    expect(lineDiff('a\nb\nc', 'a\nB\nc').map((d) => d.op).join('')).toBe(' -+ ');
  });
  it('recognises test commands', () => {
    for (const c of ['npm test', 'pnpm run test', 'npx vitest run', 'pytest -q', 'cargo test', 'go test ./...', 'cd api && python -m pytest'])
      expect(isTestCommand(c), c).toBe(true);
    for (const c of ['npm run build', 'git commit -m "test it"', 'ls tests'])
      expect(isTestCommand(c), c).toBe(false);
  });
  it('makes titles', () => {
    expect(makeTitle('Fix the login bug. Then deploy.')).toBe('Fix the login bug.');
    expect(makeTitle('', 'configure-claude-defaults')).toBe('Configure claude defaults');
  });
  it('counts fresh tokens by default and includes cache reads with all', () => {
    const u = { input: 1000, output: 200, cacheRead: 50000, cacheWrite: 300 };
    expect(tokenCount(u)).toBe(1500);
    expect(tokenCount(u, 'fresh')).toBe(1500);
    expect(tokenCount(u, 'all')).toBe(51500);

    const freshBuild = build(demo, 'demo-dark-mode.jsonl', { tokens: 'fresh' });
    const allBuild = build(demo, 'demo-dark-mode.jsonl', { tokens: 'all' });
    expect(allBuild.timeline.stats.usage.cacheRead).toBeGreaterThan(0);
    expect(allBuild.timeline.stats.tokens).toBe(
      freshBuild.timeline.stats.tokens + allBuild.timeline.stats.usage.cacheRead,
    );
    expect(allBuild.reel.stats.tokens).toBe(allBuild.timeline.stats.tokens);
    expect(allBuild.reel.scenes.at(-1)!.tokens).toBeGreaterThan(freshBuild.reel.scenes.at(-1)!.tokens);
  });
});
