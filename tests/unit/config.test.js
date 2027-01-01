import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig } from '../../server/config.js';

describe('server/config', () => {
  it('accepts loopback hosts and valid defaults', () => {
    for (const host of ['127.0.0.1', '::1', 'localhost']) {
      const cfg = loadConfig({ host, port: 4310 });
      assert.equal(cfg.host, host);
      assert.equal(cfg.port, 4310);
    }
  });

  it('refuses non-loopback host bindings', () => {
    for (const host of ['0.0.0.0', '::', '192.168.1.5', 'example.com']) {
      assert.throws(() => loadConfig({ host }), /non-loopback/);
    }
  });

  it('rejects invalid port and body size limits', () => {
    assert.throws(() => loadConfig({ host: '127.0.0.1', port: 99999 }), /PORT/);
    assert.throws(() => loadConfig({ host: '127.0.0.1', maxBodyBytes: 100 }), /MAX_BODY_BYTES/);
  });
});
