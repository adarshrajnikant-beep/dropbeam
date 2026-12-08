import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const app = await readFile(new URL('../public/js/app.js', import.meta.url), 'utf8');
const manifest = JSON.parse(await readFile(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
const serviceWorker = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8');
const robots = await readFile(new URL('../public/robots.txt', import.meta.url), 'utf8');
const sitemap = await readFile(new URL('../public/sitemap.xml', import.meta.url), 'utf8');

test('homepage includes canonical SEO and social preview metadata', () => {
  assert.match(html, /<title>DropBeam — Free P2P File &amp; Text Transfer \| Up to 50 GB, No Login<\/title>/);
  assert.match(html, /name="description"[^>]*P2P file transfer[^>]*50 GB[^>]*WebRTC[^>]*QR room codes[^>]*zero login/i);
  assert.match(html, /name="robots" content="index, follow"/);
  assert.equal((html.match(/rel="canonical"/g) ?? []).length, 1);
  assert.match(html, /rel="canonical" href="https:\/\/dropbeam-0nd0\.onrender\.com\/"/);
  for (const property of ['og:title', 'og:description', 'og:type', 'og:url', 'og:site_name', 'og:image']) {
    assert.match(html, new RegExp(`property="${property}"`));
  }
  for (const name of ['twitter:card', 'twitter:title', 'twitter:description', 'twitter:image']) {
    assert.match(html, new RegExp(`name="${name}"`));
  }
  assert.match(html, /rel="icon" type="image\/svg\+xml" href="\/favicon\.svg"/);
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
});

test('WebApplication and FAQPage JSON-LD match the site identity and visible FAQs', () => {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map((match) => JSON.parse(match[1]));
  const webApp = blocks.find((block) => block['@type'] === 'WebApplication');
  const faq = blocks.find((block) => block['@type'] === 'FAQPage');
  assert.ok(webApp);
  assert.equal(webApp.name, 'DropBeam');
  assert.equal(webApp.applicationCategory, 'UtilitiesApplication');
  assert.equal(webApp.operatingSystem, 'Any');
  assert.equal(webApp.offers.price, 0);
  assert.equal(webApp.author.name, 'Adarsh Raj');
  assert.equal(webApp.url, 'https://dropbeam-0nd0.onrender.com/');
  assert.ok(faq);
  assert.deepEqual(faq.mainEntity.map((item) => item.name), [
    'Why is the limit 50 GiB?',
    'How does direct-to-disk work?',
    'Why must both devices stay open?',
    'What do STUN and TURN do?',
  ]);
  for (const item of faq.mainEntity) assert.ok(html.includes(item.name));
});

test('crawlability files and install manifest point to the canonical app', () => {
  assert.match(robots, /User-agent: \*\s+Allow: \/\s+Sitemap: https:\/\/dropbeam-0nd0\.onrender\.com\/sitemap\.xml/);
  assert.match(sitemap, /<loc>https:\/\/dropbeam-0nd0\.onrender\.com\/<\/loc>/);
  assert.equal(manifest.name, 'DropBeam — P2P File & Text Transfer');
  assert.equal(manifest.short_name, 'DropBeam');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.scope, '/');
  assert.deepEqual(manifest.icons.map((icon) => icon.sizes), ['192x192', '512x512']);
});

test('service worker uses network-first static shell caching and bypasses private endpoints', () => {
  assert.match(serviceWorker, /request\.mode === 'navigate'.*html\|js\|css/s);
  assert.match(serviceWorker, /url\.pathname === '\/health' \|\| url\.pathname\.startsWith\('\/api\/'\)/);
  assert.match(serviceWorker, /headers\.get\('upgrade'\).*websocket/);
  assert.match(app, /serviceWorker\.register\('\/sw\.js'/);
  assert.match(app, /location\.protocol === 'https:' \|\| location\.hostname === 'localhost'/);
});
