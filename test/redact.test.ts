import { describe, expect, it } from 'vitest';
import { MASK, clipLines, isEnvPath, redactEnvBody, redactPaths, redactSecrets, redactTimeline, trimTimeline } from '../src/redact';
import { parseCodex } from '../src/parsers/codex';
import fs from 'node:fs';

describe('paths', () => {
  it('turns the home dir into ~', () => {
    expect(redactPaths('/Users/jane/code/app/x.ts', '/Users/jane')).toBe('~/code/app/x.ts');
    expect(redactPaths('cd /home/bob/proj && ls', '/Users/jane')).toBe('cd ~/proj && ls');
    expect(redactPaths('C:\\Users\\bob\\proj', '/x')).toBe('~\\proj');
  });
});

describe('secrets', () => {
  const cases: [string, string][] = [
    ['anthropic', 'key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUv'],
    ['openai', 'sk-proj-abcdefghijklmnopqrstuvwx1234'],
    ['github', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['fine-grained github', 'github_pat_11ABCDEFG0123456789_abcdefghijklmnop'],
    ['aws', 'AKIAIOSFODNN7EXAMPLE'],
    ['slack', 'xoxb-123456789012-abcdefghij'],
    ['stripe', 'sk_live_51Habcdefghijklmn'],
    ['stripe webhook', 'whsec_0123456789abcdefghijklmnopqrstuvwxyz'],
    ['google', 'AIza' + 'SyA-1234567890abcdefghijklmnopqrstu'],
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
    ['bearer', 'Authorization: Bearer abcdef0123456789abcdef'],
    ['huggingface', 'hf_abcdefghijklmnopqrstuvwxyzABCDEF'],
    ['npm', 'npm_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['digitalocean', 'dop_v1_' + '0123456789abcdef'.repeat(4)],
    ['digitalocean oauth', 'doo_v1_' + 'fedcba9876543210'.repeat(4)],
    ['digitalocean refresh', 'dor_v1_' + '0123456789abcdef'.repeat(4)],
    ['groq', 'gsk_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'.padEnd(52, 'a')],
    ['replicate', 'r8_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789a'],
    ['xai', 'xai-' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'.repeat(2) + 'abcdefgh'],
    ['shopify admin', 'shpat_' + '0123456789abcdef'.repeat(2)],
    ['shopify custom', 'shpca_' + 'fedcba9876543210'.repeat(2)],
    ['shopify private', 'shppa_' + '0123456789abcdef'.repeat(2)],
    ['shopify shared secret', 'shpss_' + 'fedcba9876543210'.repeat(2)],
    ['linear', 'lin_api_' + '0123456789abcdefABCDEF'.repeat(2)],
    ['supabase', 'sbp_' + '0123456789abcdef'.repeat(2) + '01234567'],
    ['planetscale token', 'pscale_tkn_' + 'Ab1'.repeat(12)],
    ['planetscale password', 'pscale_pw_' + 'Cd2'.repeat(12)],
    ['databricks', 'dapi' + '0123456789abcdef'.repeat(2)],
    ['databricks with suffix', 'dapi' + '0123456789abcdef'.repeat(2) + '-2'],
    ['supabase secret', 'sb_secret_' + 'Xy7_'.repeat(8)],
    ['sentry org token', 'sntrys_eyJpYXQiOjE3MDAwMDAwMDAuMCwidXJsIjoiaHR0cHM6Ly9zZW50cnkuaW8ifQ==_' + 'Ab9+/'.repeat(8) + 'Ab9'],
    ['sentry user token', 'sntryu_' + '0123456789abcdef'.repeat(4)],
    ['postman', 'PMAK-' + '0123456789abcdef01234567' + '-' + '0123456789abcdef'.repeat(2) + '01'],
    ['pulumi', 'pul-' + '0123456789abcdef'.repeat(2) + '01234567'],
  ];
  for (const [name, s] of cases) {
    it(`masks ${name}`, () => {
      const out = redactSecrets(s);
      expect(out).toContain(MASK);
      const secret = s.split(/\s/).pop()!;
      expect(out).not.toContain(secret);
    });
  }
  it('keeps only the provider prefix for Groq, Replicate and xAI keys', () => {
    expect(redactSecrets('GROQ gsk_' + 'a1'.repeat(26))).toBe(`GROQ gsk_${MASK}`);
    expect(redactSecrets('r8_' + 'B2'.repeat(19))).toBe(`r8_${MASK}`);
    expect(redactSecrets('key=xai-' + 'c3'.repeat(40))).toBe(`key=xai-${MASK}`);
  });
  it('keeps only the prefix for Shopify and Linear tokens', () => {
    expect(redactSecrets('X-Shopify-Access-Token: shpat_' + 'ab12'.repeat(8))).toBe(`X-Shopify-Access-Token: shpat_${MASK}`);
    expect(redactSecrets('lin_api_' + 'Zz9'.repeat(12))).toBe(`lin_api_${MASK}`);
  });
  it('keeps only the prefix for Supabase, PlanetScale and Databricks tokens', () => {
    expect(redactSecrets('sbp_' + 'a1'.repeat(20))).toBe(`sbp_${MASK}`);
    expect(redactSecrets('pscale_tkn_' + 'B2'.repeat(18))).toBe(`pscale_${MASK}`);
    expect(redactSecrets('pscale_pw_' + 'C3'.repeat(18))).toBe(`pscale_${MASK}`);
    expect(redactSecrets('dapi' + 'd4'.repeat(16))).toBe(`dapi${MASK}`);
    expect(redactSecrets('token=dapi' + 'e5'.repeat(16) + '-3 ok')).not.toContain('-3');
    expect(redactSecrets('sb_secret_' + 'Q9'.repeat(16))).toBe(`sb_secret_${MASK}`);
  });
  it('leaves Supabase, PlanetScale and Databricks look-alikes alone', () => {
    const s = 'the dapi docs mention sbp_ tokens, sb_secret_key and pscale_tkn_example placeholders; dapi' + 'A'.repeat(32);
    expect(redactSecrets(s)).toBe(s);
  });
  it('keeps only the prefix for Sentry, Postman and Pulumi tokens', () => {
    expect(redactSecrets('SENTRY_TOKEN: sntrys_eyJ' + 'a1B2'.repeat(12))).toBe(`SENTRY_TOKEN: sntrys_${MASK}`);
    expect(redactSecrets('auth.token=sntryu_' + 'a1'.repeat(32))).toBe(`auth.token=sntryu_${MASK}`);
    expect(redactSecrets('PMAK-' + 'ab12'.repeat(6) + '-' + 'cd34'.repeat(8) + 'ef')).toBe(`PMAK-${MASK}`);
    expect(redactSecrets('pulumi login pul-' + 'f9'.repeat(20))).toBe(`pulumi login pul-${MASK}`);
  });
  it('leaves Sentry, Postman and Pulumi look-alikes alone', () => {
    const s = [
      'sntrys_example',
      'sntrys_' + 'A'.repeat(48),
      'sntryu_' + 'ab'.repeat(16),
      'PMAK-' + 'ab12'.repeat(6) + '-' + 'cd34'.repeat(4),
      'pul-' + 'ab'.repeat(10),
      'pul-' + 'g'.repeat(40),
    ].join(' ');
    expect(redactSecrets(s)).toBe(s);
  });
  it('leaves Shopify and Linear look-alikes alone', () => {
    const s = 'set lin_api_key from env; shpat_example is a placeholder; shpat_' + 'g'.repeat(32);
    expect(redactSecrets(s)).toBe(s);
  });
  it('masks emails', () => {
    expect(redactSecrets('ping jane.doe+x@example.co.uk now')).toBe(`ping ${MASK}@${MASK} now`);
  });
  it('masks credentials in URLs', () => {
    expect(redactSecrets('postgres://admin:hunter2@db:5432/x')).toBe(`postgres://${MASK}@db:5432/x`);
  });
  it('masks env-style and quoted assignments', () => {
    expect(redactSecrets('export OPENAI_API_KEY=abc123')).toBe(`export OPENAI_API_KEY=${MASK}`);
    expect(redactSecrets('DB_PASSWORD="p@ss word"')).not.toContain('p@ss');
    expect(redactSecrets('{"apiKey": "zz9-plural-z-alpha"}')).toBe(`{"apiKey": "${MASK}"}`);
    expect(redactSecrets('const token = `abcdef123456`')).toContain(MASK);
  });
  it('masks private keys', () => {
    const k = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----';
    expect(redactSecrets(k)).toBe(MASK);
  });
  it('leaves normal prose and code alone', () => {
    const s = 'the token count is 212k tokens: fine. Use password managers. const x = getToken(user);';
    expect(redactSecrets(s)).toBe(s);
    expect(redactSecrets('import { useTheme } from "./hooks"')).toBe('import { useTheme } from "./hooks"');
    expect(redactSecrets('check whsec config before deploy')).toBe('check whsec config before deploy');
    expect(redactSecrets('read xai-docs and gsk_short and r8_short')).toBe('read xai-docs and gsk_short and r8_short');
    expect(redactSecrets('npm i @ai-sdk/xai-provider-for-grok-models')).toBe('npm i @ai-sdk/xai-provider-for-grok-models');
  });
  it('blanks every value in .env files', () => {
    expect(isEnvPath('app/.env.local')).toBe(true);
    expect(isEnvPath('src/env.ts')).toBe(false);
    expect(redactEnvBody('PORT=3000\nNAME=demo\n# comment')).toBe(`PORT=${MASK}\nNAME=${MASK}\n# comment`);
  });
});

describe('timeline redaction', () => {
  const tl = parseCodex(fs.readFileSync(new URL('../fixtures/codex-sample.jsonl', import.meta.url), 'utf8'));
  it('redacts prompts, commands and cwd', () => {
    const r = redactTimeline(tl, { home: '/home/sam' });
    const json = JSON.stringify(r);
    expect(json).not.toContain('sk-proj-abcdefghijklmnopqrstuvwx123456');
    expect(json).not.toContain('/home/sam');
    expect(r.cwd).toBe('~/work/api');
  });
  it('redacts .env diffs entirely', () => {
    const t = { ...tl, events: [{ kind: 'edit' as const, at: 0, path: '.env', created: true, added: 1, removed: 0, diff: [{ op: '+' as const, text: 'SECRET_THING=plain' }] }] };
    const r = redactTimeline(t);
    expect(r.events[0].kind === 'edit' && r.events[0].diff[0].text).toBe(`SECRET_THING=${MASK}`);
  });
  it('trims long outputs', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
    const c = clipLines(lines, 10, 80);
    expect(c).toHaveLength(10);
    expect(c.some((l) => l.includes('more lines'))).toBe(true);
    expect(clipLines(['x'.repeat(500)], 5, 40)[0].length).toBe(40);
    const t = trimTimeline({ ...tl, events: [{ kind: 'command', at: 0, command: 'x', output: lines, exitOk: true, isTest: false }] });
    expect(t.events[0].kind === 'command' && t.events[0].output.length).toBeLessThanOrEqual(14);
  });
});
