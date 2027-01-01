import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAnthropicAdapter } from '../../providers/adapters/anthropic.js';
import { resolveAndValidateEndpointUrl } from '../../providers/endpoint-validator.js';

function makeJsonResponse(obj, { status = 200, headers = {} } = {}) {
  return new Response(Buffer.from(JSON.stringify(obj), 'utf8'), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

describe('M4.2.1 — DNS Resolution SSRF Hardening (Unit)', () => {
  it('accepts public IPv4 and IPv6 DNS answers on public_custom', async () => {
    const res = await resolveAndValidateEndpointUrl('https://gw.example.com/v1', {
      endpointScope: 'public_custom',
      dnsLookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }
      ]
    });
    assert.equal(res.isIpLiteral, false);
    assert.equal(res.validatedAddresses.length, 2);
  });

  it('rejects every prohibited resolved address and mixed public/private answers', async () => {
    const prohibited = [
      [{ address: '127.0.0.1', family: 4 }],
      [{ address: '::1', family: 6 }],
      [{ address: '10.0.0.5', family: 4 }],
      [{ address: '172.16.0.1', family: 4 }],
      [{ address: '192.168.1.50', family: 4 }],
      [{ address: 'fd00::1', family: 6 }],
      [{ address: '169.254.169.254', family: 4 }],
      [{ address: 'fe80::1', family: 6 }],
      [{ address: '0.0.0.0', family: 4 }],
      [{ address: '::', family: 6 }],
      [{ address: '224.0.0.1', family: 4 }],
      [{ address: 'ff02::1', family: 6 }],
      [{ address: '::ffff:127.0.0.1', family: 6 }],
      [{ address: '::ffff:169.254.169.254', family: 6 }],
      [{ address: '::ffff:7f00:1', family: 6 }],
      // Mixed public + prohibited MUST be rejected
      [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
      [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }],
      [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.2', family: 4 }]
    ];

    for (const answers of prohibited) {
      await assert.rejects(
        () => resolveAndValidateEndpointUrl('https://rebind.example.com', {
          endpointScope: 'public_custom',
          dnsLookup: async () => answers
        }),
        (err) => err.code === 'BLOCKED_ENDPOINT_ADDRESS',
        `Expected BLOCKED_ENDPOINT_ADDRESS for ${JSON.stringify(answers)}`
      );
    }
  });

  it('fails closed on empty DNS, malformed IP, and resolver errors', async () => {
    await assert.rejects(
      () => resolveAndValidateEndpointUrl('https://empty.example.com', { dnsLookup: async () => [] }),
      (err) => err.code === 'ENDPOINT_DNS_FAILED'
    );
    await assert.rejects(
      () => resolveAndValidateEndpointUrl('https://bad.example.com', { dnsLookup: async () => [{ address: 'not-an-ip' }] }),
      (err) => err.code === 'ENDPOINT_DNS_FAILED'
    );
    await assert.rejects(
      () => resolveAndValidateEndpointUrl('https://err.example.com', { dnsLookup: async () => { throw new Error('ENOTFOUND'); } }),
      (err) => err.code === 'ENDPOINT_DNS_FAILED'
    );
  });

  it('skips DNS lookup for literal IPs', async () => {
    let dnsCalls = 0;
    const res = await resolveAndValidateEndpointUrl('https://93.184.216.34:8443', {
      endpointScope: 'public_custom',
      dnsLookup: async () => { dnsCalls += 1; return []; }
    });
    assert.equal(dnsCalls, 0);
    assert.equal(res.isIpLiteral, true);
    assert.deepEqual(res.validatedAddresses[0].address, '93.184.216.34');
  });

  it('applies local provider LAN/metadata/public-HTTP rules to resolved DNS addresses', async () => {
    // Public-looking plain HTTP hostname is rejected immediately
    await assert.rejects(
      () => resolveAndValidateEndpointUrl('http://pub.test:11434', {
        endpointScope: 'local',
        allowLan: true,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }]
      }),
      (err) => err.code === 'INVALID_ENDPOINT_URL'
    );

    // *.localhost hostname resolves via DNS and permits loopback on HTTP local
    const loop = await resolveAndValidateEndpointUrl('http://my-loop.localhost:11434', {
      endpointScope: 'local',
      allowLan: false,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }]
    });
    assert.equal(loop.isIpLiteral, false);
    assert.equal(loop.validatedAddresses[0].address, '127.0.0.1');

    // *.localhost resolving to metadata IP is blocked!
    await assert.rejects(
      () => resolveAndValidateEndpointUrl('http://evil.localhost:11434', {
        endpointScope: 'local',
        allowLan: true,
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }]
      }),
      (err) => err.code === 'BLOCKED_ENDPOINT_ADDRESS'
    );

    // LAN *.local requires allowLan opt-in
    await assert.rejects(
      () => resolveAndValidateEndpointUrl('http://lan-box.local:11434', {
        endpointScope: 'local',
        allowLan: false,
        dnsLookup: async () => [{ address: '192.168.1.50', family: 4 }]
      }),
      (err) => err.code === 'LAN_OPT_IN_REQUIRED'
    );
    const lanOk = await resolveAndValidateEndpointUrl('http://lan-box.local:11434', {
      endpointScope: 'local',
      allowLan: true,
      dnsLookup: async () => [{ address: '192.168.1.50', family: 4 }]
    });
    assert.equal(lanOk.validatedAddresses[0].address, '192.168.1.50');

    // *.local resolving to metadata IP blocked even with allowLan: true
    await assert.rejects(
      () => resolveAndValidateEndpointUrl('http://meta.local:11434', {
        endpointScope: 'local',
        allowLan: true,
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }]
      }),
      (err) => err.code === 'BLOCKED_ENDPOINT_ADDRESS'
    );

    // *.local resolving to public IP on HTTP local is always rejected
    await assert.rejects(
      () => resolveAndValidateEndpointUrl('http://pub.local:11434', {
        endpointScope: 'local',
        allowLan: true,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }]
      }),
      (err) => err.code === 'INVALID_ENDPOINT_URL'
    );
  });

  it('catches DNS answer changing between validation attempts (rebinding)', async () => {
    let attempt = 0;
    const dnsLookup = async () => {
      attempt += 1;
      return attempt === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    };

    const first = await resolveAndValidateEndpointUrl('https://flip.example.com', { endpointScope: 'public_custom', dnsLookup });
    assert.equal(first.validatedAddresses[0].address, '93.184.216.34');

    await assert.rejects(
      () => resolveAndValidateEndpointUrl('https://flip.example.com', { endpointScope: 'public_custom', dnsLookup }),
      (err) => err.code === 'BLOCKED_ENDPOINT_ADDRESS'
    );
  });
});

describe('M4.2.1 — Anthropic Separated Connectivity Semantics (Unit)', () => {
  it('reports explicit unverified status for 404/405/501 discovery without false failure or generation probe', async () => {
    for (const statusCode of [404, 405, 501]) {
      const seenMethods = [];
      const adapter = createAnthropicAdapter({
        providerId: 'anthropic_compatible',
        displayName: 'Custom Anthropic',
        fixedBaseUrl: null,
        endpointScope: 'public_custom',
        fetchImpl: async (url, init) => {
          seenMethods.push(`${init.method} ${url}`);
          return makeJsonResponse({ error: 'unsupported' }, { status: statusCode });
        }
      });

      const res = await adapter.healthCheck({
        apiKey: 'sk-ant-test-123456',
        modelId: 'my-claude-model',
        runtimeConfig: { baseUrl: 'https://gw.example.com/v1' }
      });

      assert.equal(res.ok, false);
      assert.equal(res.verified, false);
      assert.equal(res.status, 'discovery_unsupported');
      assert.equal(res.endpointReachable, true);
      assert.equal(res.authVerified, false);
      assert.equal(res.discoverySupported, false);
      assert.equal(res.modelAvailable, null);
      assert.equal(res.generationVerified, false);
      assert.equal(res.errorCode, 'DISCOVERY_UNSUPPORTED');
      // Strictly never fires POST /v1/messages implicitly
      assert.deepEqual(seenMethods, ['GET https://gw.example.com/v1/models']);
    }
  });

  it('preserves ready, model_unavailable, auth_failed, rate_limited, and unreachable/DNS statuses', async () => {
    const make = (impl) => createAnthropicAdapter({
      providerId: 'anthropic_compatible',
      displayName: 'Custom Anthropic',
      fixedBaseUrl: null,
      endpointScope: 'public_custom',
      fetchImpl: impl
    });
    const cfg = { apiKey: 'sk-ant-test-123456', modelId: 'm1', runtimeConfig: { baseUrl: 'https://gw.example.com' } };

    const ready = await make(async () => makeJsonResponse({ data: [{ id: 'm1' }] })).healthCheck(cfg);
    assert.equal(ready.ok, true);
    assert.equal(ready.verified, true);
    assert.equal(ready.status, 'ready');
    assert.equal(ready.endpointReachable, true);
    assert.equal(ready.authVerified, true);
    assert.equal(ready.discoverySupported, true);
    assert.equal(ready.modelAvailable, true);
    assert.equal(ready.generationVerified, false);

    const missingModel = await make(async () => makeJsonResponse({ data: [{ id: 'other' }] })).healthCheck(cfg);
    assert.equal(missingModel.ok, false);
    assert.equal(missingModel.status, 'model_unavailable');
    assert.equal(missingModel.authVerified, true);
    assert.equal(missingModel.modelAvailable, false);

    const authFail = await make(async () => makeJsonResponse({}, { status: 401 })).healthCheck(cfg);
    assert.equal(authFail.ok, false);
    assert.equal(authFail.status, 'auth_failed');
    assert.equal(authFail.endpointReachable, true);
    assert.equal(authFail.authVerified, false);
    assert.equal(authFail.errorCode, 'INVALID_CREDENTIAL');

    const rateLim = await make(async () => makeJsonResponse({}, { status: 429 })).healthCheck(cfg);
    assert.equal(rateLim.ok, false);
    assert.equal(rateLim.status, 'rate_limited');
    assert.equal(rateLim.endpointReachable, true);
    assert.equal(rateLim.errorCode, 'PROVIDER_RATE_LIMITED');

    const unreachable = await make(async () => { throw new TypeError('connect fail'); }).healthCheck(cfg);
    assert.equal(unreachable.ok, false);
    assert.equal(unreachable.status, 'unreachable');
    assert.equal(unreachable.endpointReachable, false);
    assert.equal(unreachable.errorCode, 'ENDPOINT_UNREACHABLE');

    const dnsFail = await make(async () => {
      const err = new Error('dns fail');
      err.code = 'ENDPOINT_DNS_FAILED';
      throw err;
    }).healthCheck(cfg);
    assert.equal(dnsFail.ok, false);
    assert.equal(dnsFail.status, 'invalid_endpoint');
    assert.equal(dnsFail.endpointReachable, false);
    assert.equal(dnsFail.errorCode, 'ENDPOINT_DNS_FAILED');
  });
});
