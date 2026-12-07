import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli';
import { findChrome } from '../../src/export';

// Seeks the demo reel through every 0.1 s in Chrome and checks the terminal pane. Run with `npm run test:e2e`.
const demo = path.resolve(__dirname, '../../fixtures/demo-dark-mode.jsonl');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibereel-term-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

// Worst case for the pane: back-to-back commands that each print more lines than fit,
// with a few very long lines mixed in. Hand-made, no real session data.
function noisySession(): string {
  const rows: object[] = [];
  const push = (type: string, message: object, extra: object = {}) =>
    rows.push({ type, uuid: `u${rows.length}`, timestamp: new Date(Date.UTC(2026, 0, 1, 10, 0, rows.length * 7)).toISOString(), cwd: '/tmp/noisy', sessionId: 's', message, ...extra });
  push('user', { role: 'user', content: 'Run the build and the tests a few times.' });
  for (let c = 0; c < 6; c++) {
    const id = `toolu_${c}`;
    const command = c % 2 ? 'npm test' : `npm run build -- --step ${c}`;
    push('assistant', { role: 'assistant', model: 'claude-opus-4-6', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }], usage: { input_tokens: 5, output_tokens: 50 } });
    const out = Array.from({ length: 30 }, (_, i) => (i % 9 === 4 ? `warn: ${'x'.repeat(300)}` : `step ${c} line ${i}`)).join('\n');
    push('user', { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: out, is_error: false }] }, { toolUseResult: { stdout: out, stderr: '' } });
  }
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}
const noisy = path.join(dir, 'noisy.jsonl');
fs.writeFileSync(noisy, noisySession());

const scan = `(() => {
  const bad = [];
  for (let i = 0; i <= window.__reel.duration * 10; i++) {
    window.__reel.seek(i / 10);
    const top = document.querySelector('.tbody').getBoundingClientRect().top;
    const lines = [...document.querySelectorAll('#tscroll .tl')];
    const cut = lines.some((l) => { const r = l.getBoundingClientRect(); return r.top < top - 0.5 && r.bottom > top + 0.5; });
    const hidden = lines.some((l) => l.classList.contains('cmd') && !l.classList.contains('old') && l.getBoundingClientRect().top < top - 0.5);
    if (cut || hidden) bad.push(i / 10);
  }
  return bad;
})()`;

describe.each([
  ['demo', '16:9', demo, 1280, 720],
  ['demo', '9:16', demo, 720, 1280],
  ['noisy', '16:9', noisy, 1280, 720],
  ['noisy', '9:16', noisy, 720, 1280],
])('terminal %s %s', (name, aspect, fixture, width, height) => {
  it('never slices a line at the top and keeps the current command on screen', async () => {
    const out = `term-${name}-${aspect.replace(':', 'x')}.html`;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await main(['--file', fixture, '--out', out, '--aspect', aspect], dir)).toBe(0);
    log.mockRestore();
    const puppeteer = (await import('puppeteer-core' as string)).default;
    const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width, height });
      await page.goto(pathToFileURL(path.join(dir, out)).href + '?capture=1', { waitUntil: 'load' });
      await page.waitForFunction('window.__reel && window.__reel.ready');
      expect(await page.evaluate(scan)).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 120_000);
});

it('seeks with Home, End and digits without intercepting modified shortcuts', async () => {
  const out = 'player-shortcuts.html';
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await main(['--file', demo, '--out', out], dir)).toBe(0);
  } finally {
    log.mockRestore();
  }
  const puppeteer = (await import('puppeteer-core' as string)).default;
  const browser = await puppeteer.launch({ executablePath: findChrome(), headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path.join(dir, out)).href + '?capture=1', { waitUntil: 'load' });
    await page.waitForFunction('window.__reel && window.__reel.ready');
    const position = () => page.$eval('#fill', (node: HTMLElement) => node.style.width);

    await page.keyboard.press('ArrowRight');
    expect(await position()).not.toBe('0%');
    await page.keyboard.press('Home');
    expect(await position()).toBe('0%');
    await page.keyboard.press('5');
    expect(await position()).toBe('50%');

    const browserCanHandle = await page.evaluate(() =>
      ['ctrlKey', 'metaKey', 'altKey'].every(modifier =>
        ['Home', 'End', '9'].every(key =>
          window.dispatchEvent(new KeyboardEvent('keydown', { key, [modifier]: true, cancelable: true })),
        ),
      ),
    );
    expect(browserCanHandle).toBe(true);
    expect(await position()).toBe('50%');

    // The older shortcuts must not swallow browser combos like Cmd+R or Ctrl+ArrowRight either.
    const theme = await page.$eval('body', (b: HTMLElement) => b.dataset.theme);
    await page.evaluate(() => {
      for (const key of ['ArrowRight', 'ArrowLeft', 'r', 't', ' '])
        for (const modifier of ['ctrlKey', 'metaKey', 'altKey'])
          window.dispatchEvent(new KeyboardEvent('keydown', { key, [modifier]: true, cancelable: true }));
    });
    expect(await position()).toBe('50%');
    expect(await page.$eval('body', (b: HTMLElement) => b.dataset.theme)).toBe(theme);

    // Typing in a field on a page embedding the player should not seek.
    await page.evaluate(() => {
      const input = document.createElement('input');
      input.id = 'probe';
      document.body.appendChild(input);
    });
    await page.focus('#probe');
    await page.keyboard.press('2');
    await page.keyboard.press('Home');
    expect(await position()).toBe('50%');
    await page.$eval('#probe', (node: HTMLElement) => { node.blur(); node.remove(); });

    await page.keyboard.down('Shift');
    await page.keyboard.press('Digit3');
    await page.keyboard.up('Shift');
    expect(await position()).toBe('50%');

    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', code: 'Numpad3', location: 3 }));
    });
    expect(await position()).toBe('30%');

    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '9', code: 'Digit9', repeat: true }));
    });
    expect(await position()).toBe('30%');

    await page.keyboard.press('0');
    expect(await position()).toBe('0%');
    await page.keyboard.press('9');
    expect(await position()).toBe('90%');
    await page.keyboard.press('Space');
    await page.waitForFunction(() => parseFloat(document.getElementById('fill')!.style.width) > 90);
    await page.keyboard.press('End');
    // Wait for playback to advance if the end seek accidentally restarts it.
    await page.evaluate(() => new Promise<void>(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    expect(await position()).toBe('100%');
    expect(await page.$eval('#end', (node: HTMLElement) => Number(node.style.opacity))).toBeGreaterThan(0);
  } finally {
    await browser.close();
  }
}, 120_000);
