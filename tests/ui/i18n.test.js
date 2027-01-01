import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

describe('ui/i18n & static shell hygiene', () => {
  it('en.json and id.json have exact key parity and non-empty strings', async () => {
    const en = JSON.parse(await fs.readFile(path.join(ROOT, 'ui/i18n/en.json'), 'utf8'));
    const id = JSON.parse(await fs.readFile(path.join(ROOT, 'ui/i18n/id.json'), 'utf8'));

    const enKeys = Object.keys(en).sort();
    const idKeys = Object.keys(id).sort();
    assert.deepEqual(idKeys, enKeys);

    for (const key of enKeys) {
      assert.equal(typeof en[key], 'string');
      assert.equal(typeof id[key], 'string');
      assert.ok(en[key].trim().length > 0, `Empty en value for ${key}`);
      assert.ok(id[key].trim().length > 0, `Empty id value for ${key}`);
    }
  });

  it('index.html complies with strict CSP (no inline scripts/styles/event handlers)', async () => {
    const html = await fs.readFile(path.join(ROOT, 'ui/index.html'), 'utf8');
    assert.equal(/<style[\s>]/i.test(html), false, 'Unexpected inline <style> tag');
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'Unexpected inline event handler');
    assert.match(html, /<link\s+rel=["']icon["'][^>]*href=["']\/assets\/favicon\.svg["']/i);
    const scriptTags = html.match(/<script\b[^>]*>/gi) || [];
    assert.ok(scriptTags.length > 0);
    for (const tag of scriptTags) {
      assert.match(tag, /\bsrc=["']\/js\//i, `Inline or non-local script detected: ${tag}`);
    }
  });

  it('local favicon asset and responsive hamburger cascade guards exist', async () => {
    const favicon = await fs.readFile(path.join(ROOT, 'ui/assets/favicon.svg'), 'utf8');
    assert.match(favicon, /<svg\b/i);

    const layoutCss = await fs.readFile(path.join(ROOT, 'ui/styles/layout.css'), 'utf8');
    assert.match(layoutCss, /\.icon-button\.mobile-nav-toggle\s*\{\s*display:\s*none;/i);
    assert.match(layoutCss, /\.icon-button\.mobile-nav-toggle\s*\{\s*display:\s*inline-flex;/i);

    const en = JSON.parse(await fs.readFile(path.join(ROOT, 'ui/i18n/en.json'), 'utf8'));
    const id = JSON.parse(await fs.readFile(path.join(ROOT, 'ui/i18n/id.json'), 'utf8'));
    assert.equal(en['nav.primaryAria'], 'Primary navigation');
    assert.equal(id['nav.primaryAria'], 'Navigasi utama');
    assert.equal(en['nav.areasAria'], 'Application areas');
    assert.equal(id['nav.areasAria'], 'Area aplikasi');
  });
});
