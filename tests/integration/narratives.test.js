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
            // non-JSON
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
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
  return { server: app.server, port: app.server.address().port };
}

beforeEach(async () => {
  tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m2-api-'));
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

describe('M2 Narrative Pack HTTP API integration', () => {
  it('supports preview -> confirm -> switch -> context -> delete -> restart persistence', async () => {
    // First run seeds sample pack once
    const initial = await rawRequest({ port, path: '/api/narratives' });
    assert.equal(initial.status, 200);
    assert.equal(initial.json.packs.length, 1);
    assert.equal(initial.json.activePackId, 'the-lantern-quay');

    const mdContent = `# Cloud Archivists
## World Overview
High-altitude weather stations connected by winch lines.
## Characters
### Sera Vale
Role: Signal Keeper
Personality: Calm under storm pressure.
`;

    // Preview must NOT persist
    const previewRes = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/import/preview',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'markdown', filename: 'cloud-archivists.md', content: mdContent })
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.json.preview.valid, true);
    assert.equal(previewRes.json.preview.pack.id, 'cloud-archivists');
    assert.equal(Array.isArray(previewRes.json.preview.warnings), true);
    assert.equal(Array.isArray(previewRes.json.preview.ignoredContent), true);

    const afterPreview = await rawRequest({ port, path: '/api/narratives' });
    assert.equal(afterPreview.json.packs.length, 1);

    // Confirm persists
    const confirmRes = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/import/confirm',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'markdown', filename: 'cloud-archivists.md', content: mdContent, confirmed: true })
    });
    assert.equal(confirmRes.status, 201);
    assert.equal(confirmRes.json.pack.id, 'cloud-archivists');

    // Switch active pack
    const selectRes = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/cloud-archivists/select',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(selectRes.status, 200);
    assert.equal(selectRes.json.activePackId, 'cloud-archivists');

    // Read-only context reflects switched active pack
    const ctxRes = await rawRequest({ port, path: '/api/narratives/active/context' });
    assert.equal(ctxRes.status, 200);
    assert.equal(ctxRes.json.context.pack.id, 'cloud-archivists');
    assert.equal(ctxRes.json.context.trustBoundary.dataClassification, 'untrusted_narrative_data');
    assert.equal(ctxRes.json.context.trustBoundary.executableInstructions, false);

    // Restart server and verify both packs + active selection persist
    await new Promise((resolve) => server.close(resolve));
    const restarted = await bootServer(tempDataDir);
    server = restarted.server;
    port = restarted.port;

    const afterRestart = await rawRequest({ port, path: '/api/narratives' });
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.json.packs.length, 2);
    assert.equal(afterRestart.json.activePackId, 'cloud-archivists');

    // Delete requires explicit confirm=true
    const unconfirmedDel = await rawRequest({ port, method: 'DELETE', path: '/api/narratives/cloud-archivists' });
    assert.equal(unconfirmedDel.status, 400);

    // Deleting active pack clears activePackId to null
    const delRes = await rawRequest({ port, method: 'DELETE', path: '/api/narratives/cloud-archivists?confirm=true' });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.wasActive, true);
    assert.equal(delRes.json.activePackId, null);

    const noCtx = await rawRequest({ port, path: '/api/narratives/active/context' });
    assert.equal(noCtx.status, 404);
    assert.equal(noCtx.json.error.code, 'NO_ACTIVE_PACK');
  });

  it('rejects malformed JSON, oversized packs, bad encoding, and path traversal via API', async () => {
    const malformed = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/import/preview',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'json', content: '{broken json' })
    });
    assert.equal(malformed.status, 200);
    assert.equal(malformed.json.preview.valid, false);
    assert.equal(malformed.json.preview.errors[0].code, 'MALFORMED_JSON');

    const badEncoding = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/import/preview',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'markdown', contentBase64: Buffer.from([0xff, 0xfe]).toString('base64') })
    });
    assert.equal(badEncoding.status, 400);
    assert.equal(badEncoding.json.error.code, 'INVALID_ENCODING');

    const oversized = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/import/preview',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'markdown', content: 'x'.repeat(1024 * 1024 + 512) })
    });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.json.error.code, 'PACK_TOO_LARGE');

    const traversal = await rawRequest({ port, path: '/api/narratives/..%2f..%2fsettings' });
    assert.equal(traversal.status, 400);
    assert.equal(traversal.json.error.code, 'PATH_TRAVERSAL_DENIED');

    const badFilename = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/import/preview',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'markdown', filename: '../evil.md', content: '# Hi' })
    });
    assert.equal(badFilename.status, 400);
    assert.equal(badFilename.json.error.code, 'PATH_TRAVERSAL_DENIED');
  });
});
