import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const app = await readFile(new URL('../public/js/app.js', import.meta.url), 'utf8');
const styles = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8');

test('power feature controls are present in the page and wired by the app', () => {
  const elementBlock = app.match(/Object\.fromEntries\(\[([\s\S]*?)\]\.map/);
  assert.ok(elementBlock, 'app element map should exist');
  const ids = [...elementBlock[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  for (const id of ids) assert.match(html, new RegExp(`id="${id}"`), `missing page element: ${id}`);

  assert.match(html, /type="file" multiple/);
  assert.match(html, /id="transferHistory"/);
  assert.match(html, /id="themeToggle"/);
  assert.match(html, /id="soundToggle"/);
  assert.match(html, /id="leaveRoomButton"[^>]*>Disconnect \/ Leave Room/);
  assert.match(html, /href="mailto:adarshrajnikant@gmail\.com"/);
  assert.match(app, /window\.addEventListener\('online'/);
  assert.match(app, /document\.addEventListener\('visibilitychange'/);
  assert.match(app, /client\?\.recover\(\)/);
  assert.match(html, /id="selectedFilesSummary"/);
  assert.match(html, /id="sendSelectedFilesButton"[^>]*>Send Selected Files/);
  assert.match(html, /id="clearSelectedFilesButton"[^>]*>Clear/);
  for (const section of ['about', 'privacy', 'terms', 'faq', 'contact']) {
    assert.match(html, new RegExp(`data-info-panel="${section}"`));
    assert.match(html, new RegExp(`data-info-modal="${section}"`));
  }
  assert.match(app, /elements\.infoDialog\.showModal\(\)/);
  assert.match(app, /event\.target === elements\.infoDialog/);
  assert.match(app, /window\.showSaveFilePicker/);
  assert.match(app, /new window\.BarcodeDetector/);
  assert.match(app, /async function processSendQueue/);
  assert.match(app, /function speedEtaLabel/);
  assert.match(app, /function showToast/);
  assert.match(styles, /:root\[data-theme="dark"\]/);
});
