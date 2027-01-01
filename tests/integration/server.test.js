import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createLogger } from '../../security/redactor.js';
import { createAppServer } from '../../server/index.js';

function rawRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON response
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

let tempDataDir;
let server;
let port;

async function bootServer(dataDir) {
  const silentLogger = createLogger({ scope: 'test', writer: () => {} });
  const app = await createAppServer({ host: '127.0.0.1', port: 0, dataDir }, { logger: silentLogger });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const address = app.server.address();
  return { server: app.server, port: address.port, address };
}

beforeEach(async () => {
  tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m1-srv-'));
  const booted = await bootServer(tempDataDir);
  server = booted.server;
  port = booted.port;
});

afterEach(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
    server = null;
  }
  await fs.rm(tempDataDir, { recursive: true, force: true });
});

describe('server HTTP integration (M1)', () => {
  it('binds strictly to loopback and attaches security headers and requestId', async () => {
    const addr = server.address();
    assert.equal(addr.address, '127.0.0.1');

    const res = await rawRequest({
      port,
      path: '/api/health',
      headers: { 'X-Request-Id': 'req-custom-123' }
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.status, 'ok');
    assert.equal(res.json.milestone, 'M4');
    assert.equal(res.headers['x-request-id'], 'req-custom-123');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    assert.match(res.headers['content-security-policy'], /default-src 'self'/);
    assert.match(res.headers['content-security-policy'], /script-src 'self'/);
  });

  it('rejects spoofed Host headers to prevent DNS rebinding', async () => {
    const res = await rawRequest({
      port,
      path: '/api/health',
      headers: { Host: `evil.example:${port}` }
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'INVALID_HOST');
  });

  it('rejects cross-origin and cross-site requests on state-changing routes', async () => {
    const badOrigin = await rawRequest({
      port,
      method: 'PATCH',
      path: '/api/settings',
      headers: {
        Origin: 'https://evil.example',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ uiLanguage: 'id' })
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.json.error.code, 'INVALID_ORIGIN');

    const nullOrigin = await rawRequest({
      port,
      method: 'PATCH',
      path: '/api/settings',
      headers: {
        Origin: 'null',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ uiLanguage: 'id' })
    });
    assert.equal(nullOrigin.status, 403);

    const crossSite = await rawRequest({
      port,
      method: 'PATCH',
      path: '/api/settings',
      headers: {
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ uiLanguage: 'id' })
    });
    assert.equal(crossSite.status, 403);

    // Allowed exact loopback origin succeeds
    const okOrigin = await rawRequest({
      port,
      method: 'PATCH',
      path: '/api/settings',
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ uiLanguage: 'id' })
    });
    assert.equal(okOrigin.status, 200);
    assert.equal(okOrigin.json.settings.uiLanguage, 'id');
  });

  it('blocks path traversal attempts on static routes', async () => {
    for (const badPath of ['/..%2fpackage.json', '/%2e%2e/server/index.js', '/styles/../../package.json', '/foo%00bar']) {
      const res = await rawRequest({ port, path: badPath });
      assert.equal(res.status, 400, `Expected 400 for ${badPath}, got ${res.status}`);
      assert.equal(res.json.error.code, 'PATH_TRAVERSAL_DENIED');
    }
  });

  it('persists UI language and theme across server restarts', async () => {
    const patchRes = await rawRequest({
      port,
      method: 'PATCH',
      path: '/api/settings',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uiLanguage: 'id', theme: 'dark' })
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.settings.uiLanguage, 'id');
    assert.equal(patchRes.json.settings.theme, 'dark');

    // Restart server pointing at the same dataDir
    await new Promise((resolve) => server.close(resolve));
    const restarted = await bootServer(tempDataDir);
    server = restarted.server;
    port = restarted.port;

    const getRes = await rawRequest({ port, path: '/api/settings' });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.settings.uiLanguage, 'id');
    assert.equal(getRes.json.settings.theme, 'dark');
  });

  it('rejects invalid settings, unsupported content types, and oversized bodies', async () => {
    const invalidLang = await rawRequest({
      port,
      method: 'PATCH',
      path: '/api/settings',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uiLanguage: 'fr' })
    });
    assert.equal(invalidLang.status, 400);

    const wrongMime = await rawRequest({
      port,
      method: 'PATCH',
      path: '/api/settings',
      headers: { 'Content-Type': 'text/plain' },
      body: 'uiLanguage=id'
    });
    assert.equal(wrongMime.status, 415);

    const invalidJson = await rawRequest({
      port,
      method: 'PATCH',
      path: '/api/settings',
      headers: { 'Content-Type': 'application/json' },
      body: '{"bad":'
    });
    assert.equal(invalidJson.status, 400);

    const oversized = await rawRequest({
      port,
      method: 'PATCH',
      path: '/api/settings',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(2 * 1024 * 1024 + 1024) })
    });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.json.error.code, 'PAYLOAD_TOO_LARGE');
  });

  it('returns explicit 501 NOT_IMPLEMENTED for planned M5-M7 APIs', async () => {
    for (const [apiPath, expectedMilestone] of [
      ['/api/sessions', 'M5'],
      ['/api/exports', 'M7']
    ]) {
      const res = await rawRequest({ port, path: apiPath });
      assert.equal(res.status, 501, `Expected 501 for ${apiPath}`);
      assert.equal(res.json.error.code, 'NOT_IMPLEMENTED');
      assert.equal(res.json.error.milestone, expectedMilestone);
    }
  });

  it('serves the UI shell and i18n assets cleanly', async () => {
    const indexRes = await rawRequest({ port, path: '/' });
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers['content-type'], /text\/html/);
    assert.match(indexRes.text, /Gargantuan/);

    const idRes = await rawRequest({ port, path: '/i18n/id.json' });
    assert.equal(idRes.status, 200);
    assert.equal(idRes.json['nav.appSettings'], 'Pengaturan Aplikasi');
  });
});
