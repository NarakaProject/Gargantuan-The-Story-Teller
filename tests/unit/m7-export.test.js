import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { EXPORT_FORMAT, EXPORT_SCHEMA_VERSION, ExportService } from '../../exports/service.js';
import { ensureDataLayout } from '../../storage/paths.js';
import { canonicalSha256 } from '../../utils/canonical-json.js';

function signBundle(body) {
  return { ...body, packageSha256: canonicalSha256(body) };
}

describe('M7.0 Unit — ExportService Validation, Path Guards & Secret Exclusion', () => {
  const dirs = [];
  afterEach(async () => {
    while (dirs.length > 0) await fs.rm(dirs.pop(), { recursive: true, force: true });
  });

  async function makeSvc() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m7u-'));
    dirs.push(dir);
    const layout = await ensureDataLayout(dir);
    const svc = new ExportService(layout, {
      narrativeStore: { lockCoordinator: { withPackLock: (_id, fn) => fn() } },
      charactersStore: {},
      sessionsStore: { withSessionLock: (_id, fn) => fn(), loadAndReconcile: async () => ({ valid: true, recovered: false, warnings: [] }) }
    });
    return { layout, svc };
  }

  it('rejects unsupported format/schemaVersion, corrupted checksums, duplicate paths, and malformed JSON entries', async () => {
    const { svc } = await makeSvc();

    const badFormat = await svc.previewImport({ format: 'wrong', schemaVersion: EXPORT_SCHEMA_VERSION, entries: [] });
    assert.equal(badFormat.valid, false);
    assert.equal(badFormat.compatible, false);

    const content = JSON.stringify({ id: 'p1' });
    const buf = Buffer.from(content, 'utf8');
    const sha = crypto.createHash('sha256').update(buf).digest('hex');

    const validSigned = signBundle({
      format: EXPORT_FORMAT,
      schemaVersion: EXPORT_SCHEMA_VERSION,
      createdAt: '2027-01-01T00:00:00.000Z',
      scope: 'pack',
      entries: [{ path: 'narratives/p1.json', kind: 'narrative_pack', encoding: 'utf8', sha256: sha, sizeBytes: buf.byteLength, content }],
      preferences: null,
      manifest: { packIds: ['p1'], characterPackIds: [], sessionIds: [], entryCount: 1, totalBytes: buf.byteLength }
    });
    const okPrev = await svc.previewImport(validSigned);
    assert.equal(okPrev.valid, true);
    assert.deepEqual(okPrev.willCreate, ['narratives/p1.json']);

    // Tampered packageSha256
    const tampered = { ...validSigned, packageSha256: '0'.repeat(64) };
    assert.equal((await svc.previewImport(tampered)).valid, false);

    // Malformed JSON entry
    const badJsonBuf = Buffer.from('{bad', 'utf8');
    const badJsonBundle = signBundle({
      ...validSigned,
      packageSha256: undefined,
      entries: [{ path: 'narratives/p1.json', kind: 'narrative_pack', encoding: 'utf8', sha256: crypto.createHash('sha256').update(badJsonBuf).digest('hex'), sizeBytes: badJsonBuf.byteLength, content: '{bad' }]
    });
    delete badJsonBundle.packageSha256;
    const reSignedBad = signBundle(badJsonBundle);
    assert.equal((await svc.previewImport(reSignedBad)).valid, false);
  });

  it('rejects path traversal, vault paths, and secret/credential fields inside preferences', async () => {
    const { svc } = await makeSvc();
    const makeEntry = (relPath) => {
      const buf = Buffer.from('{}', 'utf8');
      return { path: relPath, kind: 'unknown', encoding: 'utf8', sha256: crypto.createHash('sha256').update(buf).digest('hex'), sizeBytes: buf.byteLength, content: '{}' };
    };

    for (const badPath of ['../evil.json', 'vault/vault.enc.json', 'narratives/../../secret.json', 'backups/b1.json', 'config/providers.json', 'narratives/a\\b.json']) {
      const b = signBundle({
        format: EXPORT_FORMAT,
        schemaVersion: EXPORT_SCHEMA_VERSION,
        entries: [makeEntry(badPath)],
        preferences: null,
        manifest: {}
      });
      const prev = await svc.previewImport(b);
      assert.equal(prev.valid, false, `Expected ${badPath} to be rejected`);
    }

    const withCredKey = signBundle({
      format: EXPORT_FORMAT,
      schemaVersion: EXPORT_SCHEMA_VERSION,
      entries: [makeEntry('narratives/safe.json')],
      preferences: { providerPreferences: { activeCredentialId: 'cred_123' } },
      manifest: {}
    });
    assert.equal((await svc.previewImport(withCredKey)).valid, false);

    const withApiToken = signBundle({
      format: EXPORT_FORMAT,
      schemaVersion: EXPORT_SCHEMA_VERSION,
      entries: [makeEntry('narratives/safe.json')],
      preferences: { providerPreferences: { baseUrl: 'https://example.com/gsk_1234567890abcdefghijklmn' } },
      manifest: {}
    });
    assert.equal((await svc.previewImport(withApiToken)).valid, false);
  });
});
