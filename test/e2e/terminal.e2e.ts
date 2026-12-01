import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli';
import { findChrome } from '../../src/export';

// Seeks the demo reel through every 0.1 s in Chrome and checks the terminal pane. Run with `npm run test:e2e`.
const fixture = path.resolve(__dirname, '../../fixtures/demo-dark-mode.jsonl');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibereel-term-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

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
  ['16:9', 1280, 720],
  ['9:16', 720, 1280],
])('terminal %s', (aspect, width, height) => {
  it('never slices a line at the top and keeps the current command on screen', async () => {
    const out = `term-${aspect.replace(':', 'x')}.html`;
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
