import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createAnthropicAdapter } from '../../providers/adapters/anthropic.js';
import { createSafeFetch } from '../../providers/safe-http.js';
import { createAppServer } from '../../server/index.js';

const FAST_KDF = { N: 16384, r: 8, p: 1 };
const TEST_SECRET = 'm421-test-passphrase-local';

function makeJsonResponse(obj, { status = 200 } = {}) {
  return new Response(Buffer.from(JSON.stringify(obj), 'utf8'), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

describe('M4.2.1 — Request-Scoped DNS-Pinned HTTP & Anthropic Test Connection Integration', () => {
  const servers = [];
  const tempDirs = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      await new Promise((r) => s.close(r));
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      await fs.rm(d, { recursive: true, force: true });
    }
  });

  it('pins outbound socket to validated IP, preserves Host header, blocks DNS flip, rejects redirect & honors AbortSignal', async () => {
    const receivedHosts = [];
    let serverHits = 0;

    const target = http.createServer((req, res) => {
      serverHits += 1;
      receivedHosts.push(req.headers.host);
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data' });
        res.end();
        return;
      }
      if (req.url === '/slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"late":true}');
          }
        }, 400);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'local-pinned:q4' }] }));
    });
    servers.push(target);
    await new Promise((r) => target.listen(0, '127.0.0.1', r));
    const { port } = target.address();

    let flip = false;
    const safeFetch = createSafeFetch({
      endpointScope: 'local',
      allowLan: false,
      dnsLookup: async () => {
        if (flip) return [{ address: '169.254.169.254', family: 4 }];
        return [{ address: '127.0.0.1', family: 4 }];
      }
    });

    // 1. Valid pinned request preserves original Host header (uses *.localhost so hostname goes through DNS + pinned lookup)
    const res = await safeFetch(`http://local-relay.localhost:${port}/api/tags`, { method: 'GET' });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.models[0].name, 'local-pinned:q4');
    assert.equal(receivedHosts[0], `local-relay.localhost:${port}`);
    assert.equal(serverHits, 1);

    // 2. DNS rebinding flip to metadata IP fails closed BEFORE opening any socket
    flip = true;
    await assert.rejects(
      () => safeFetch(`http://local-relay.localhost:${port}/api/tags`, { method: 'GET' }),
      (err) => err.code === 'BLOCKED_ENDPOINT_ADDRESS'
    );
    assert.equal(serverHits, 1); // Server was NOT contacted!

    // 3. Redirect to metadata IP is rejected cleanly without following
    flip = false;
    await assert.rejects(
      () => safeFetch(`http://local-relay.localhost:${port}/redirect`, { method: 'GET' }),
      (err) => err.code === 'INVALID_PROVIDER_RESPONSE'
    );
    assert.equal(serverHits, 2);

    // 4. AbortSignal cancels stalled request promptly
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 40);
    try {
      await assert.rejects(
        () => safeFetch(`http://local-relay.localhost:${port}/slow`, { method: 'GET', signal: ac.signal }),
        (err) => err.name === 'AbortError'
      );
    } finally {
      clearTimeout(timer);
    }
  });

  it('keeps credential healthy (not invalid) when Anthropic discovery returns 404 and marks auth_failed on 401', async () => {
    let mode = '404';
    const seenCalls = [];
    const customAnthropic = createAnthropicAdapter({
      providerId: 'anthropic_compatible',
      displayName: 'Custom Anthropic Messages',
      fixedBaseUrl: null,
      endpointScope: 'public_custom',
      fetchImpl: async (url, init) => {
        seenCalls.push(`${init.method} ${url}`);
        if (mode === '404') return makeJsonResponse({ error: 'no models endpoint' }, { status: 404 });
        return makeJsonResponse({ error: 'unauthorized' }, { status: 401 });
      }
    });

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m421-int-'));
    tempDirs.push(dir);
    const app = await createAppServer(
      { host: '127.0.0.1', port: 0, dataDir: dir },
      { kdfOverride: FAST_KDF, providerAdapters: new Map([['anthropic_compatible', customAnthropic]]) }
    );
    servers.push(app.server);
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const req = async (method, urlPath, body) => {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: baseUrl,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };

    await req('POST', '/api/vault/create', { masterSecret: TEST_SECRET });
    const cred = (await req('POST', '/api/vault/credentials', {
      providerId: 'anthropic_compatible',
      label: 'GW Key',
      apiKey: 'sk-ant-custom-test-key-12345'
    })).data.credential;

    await req('PUT', '/api/providers/anthropic_compatible/config', {
      enabled: true,
      makeActive: true,
      baseUrl: 'https://gateway.example.com/v1',
      modelId: 'manual-claude-model'
    });
    await req('PUT', '/api/providers/anthropic_compatible/active-credential', { credentialId: cred.id });

    // 404 discovery -> unverified status, NO implicit POST /v1/messages, credential NOT marked invalid!
    const unverifiedRes = await req('POST', '/api/providers/anthropic_compatible/test', {});
    assert.equal(unverifiedRes.status, 200);
    assert.equal(unverifiedRes.data.result.ok, false);
    assert.equal(unverifiedRes.data.result.verified, false);
    assert.equal(unverifiedRes.data.result.status, 'discovery_unsupported');
    assert.equal(unverifiedRes.data.result.endpointReachable, true);
    assert.equal(unverifiedRes.data.result.authVerified, false);
    assert.equal(unverifiedRes.data.result.discoverySupported, false);
    assert.equal(unverifiedRes.data.result.generationVerified, false);
    assert.deepEqual(seenCalls, ['GET https://gateway.example.com/v1/models']);

    const after404 = await req('GET', '/api/providers');
    const cMeta404 = after404.data.providers.find((p) => p.providerId === 'anthropic_compatible').credentials[0];
    assert.notEqual(cMeta404.healthState, 'invalid');
    assert.equal(cMeta404.lastErrorCode, 'DISCOVERY_UNSUPPORTED');

    // 401 -> auth_failed, credential IS marked invalid
    mode = '401';
    const authFailRes = await req('POST', '/api/providers/anthropic_compatible/test', {});
    assert.equal(authFailRes.status, 200);
    assert.equal(authFailRes.data.result.status, 'auth_failed');
    assert.equal(authFailRes.data.result.authVerified, false);
    const after401 = await req('GET', '/api/providers');
    const cMeta401 = after401.data.providers.find((p) => p.providerId === 'anthropic_compatible').credentials[0];
    assert.equal(cMeta401.healthState, 'invalid');
  });
});
