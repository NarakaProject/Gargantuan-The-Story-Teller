import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { getNarrativeContext } from '../../narratives/context-provider.js';
import { parseDocumentRaw } from '../../narratives/document-parser.js';
import { NarrativeService } from '../../narratives/service.js';
import { createLogger } from '../../security/redactor.js';
import { createAppServer } from '../../server/index.js';
import { COMMIT_OUTCOMES, NarrativeStore } from '../../storage/narratives-store.js';
import { ensureDataLayout } from '../../storage/paths.js';

function rawRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: { Host: `127.0.0.1:${port}`, ...headers }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, buf, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

const DOC_ALPHA = '# Alpha Signal\n\nPrimary operations note for the ridge station.\n';
const DOC_BETA = '# Beta Addendum\n\nWinter shutter maintenance clarification.\n';

let tempDataDir;
let server;
let port;
let store;
let service;

async function bootApp(dataDir) {
  const silentLogger = createLogger({ scope: 'test', writer: () => {} });
  const app = await createAppServer({ host: '127.0.0.1', port: 0, dataDir }, { logger: silentLogger });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  return { ...app, port: app.server.address().port };
}

beforeEach(async () => {
  tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-v31-docs-'));
  const app = await bootApp(tempDataDir);
  server = app.server;
  port = app.port;
  store = app.narrativeStore;
  service = app.narrativeService;
});

afterEach(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
    server = null;
  }
  await fs.rm(tempDataDir, { recursive: true, force: true });
});

describe('M2 v3.1 Raw Document Import API & Hash Binding', () => {
  it('enforces mandatory X-Expected-SHA256, raw content types, UTF-8, NUL, and exact 2 MiB limit', async () => {
    const badType = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/the-lantern-quay/documents/import/preview',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: DOC_ALPHA })
    });
    assert.equal(badType.status, 415);
    assert.equal(badType.json.error.code, 'UNSUPPORTED_MEDIA_TYPE');

    const badCharset = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/the-lantern-quay/documents/import/preview',
      headers: { 'Content-Type': 'text/plain; charset=latin1' },
      body: DOC_ALPHA
    });
    assert.equal(badCharset.status, 415);
    assert.equal(badCharset.json.error.code, 'UNSUPPORTED_CHARSET');

    const badUtf8 = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/the-lantern-quay/documents/import/preview',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: Buffer.from([0xff, 0xfe, 0x41])
    });
    assert.equal(badUtf8.status, 400);
    assert.equal(badUtf8.json.error.code, 'INVALID_ENCODING');

    const nulByte = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/the-lantern-quay/documents/import/preview',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: Buffer.from('hello\0world', 'utf8')
    });
    assert.equal(nulByte.status, 400);
    assert.equal(nulByte.json.error.code, 'INVALID_ENCODING');

    const oversized = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/the-lantern-quay/documents/import/preview',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: Buffer.alloc(2 * 1024 * 1024 + 1, 0x61)
    });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.json.error.code, 'DOCUMENT_TOO_LARGE');

    // Missing hash
    const missingHash = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/the-lantern-quay/documents/import/confirm?confirmed=true&filename=alpha.txt',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: DOC_ALPHA
    });
    assert.equal(missingHash.status, 400);
    assert.equal(missingHash.json.error.code, 'MISSING_EXPECTED_HASH');

    // Malformed hash
    const badHash = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/the-lantern-quay/documents/import/confirm?confirmed=true&filename=alpha.txt',
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Expected-SHA256': 'not-a-hash' },
      body: DOC_ALPHA
    });
    assert.equal(badHash.status, 400);
    assert.equal(badHash.json.error.code, 'INVALID_EXPECTED_HASH');

    // Mismatched hash (content changed after preview) -> zero sidecar directory created!
    const mismatch = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/the-lantern-quay/documents/import/confirm?confirmed=true&filename=alpha.txt',
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Expected-SHA256': sha256Hex('different content') },
      body: DOC_ALPHA
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.error.code, 'CONTENT_HASH_MISMATCH');

    const docsDirExists = await fs.access(path.join(tempDataDir, 'narratives', 'the-lantern-quay.docs')).then(() => true, () => false);
    assert.equal(docsDirExists, false);
  });

  it('supports multi-doc preview/confirm, exact raw download, ordering shift/reorder, relationships, deletion, and rich context', async () => {
    const hashA = sha256Hex(DOC_ALPHA);
    const hashB = sha256Hex(DOC_BETA);

    // Preview does NOT persist
    const prevA = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/the-lantern-quay/documents/import/preview?filename=alpha.md&role=primary_canon',
      headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      body: DOC_ALPHA
    });
    assert.equal(prevA.status, 200);
    assert.equal(prevA.json.preview.sha256, hashA);
    assert.equal(prevA.json.preview.roleAuthority, 'descriptive_only');

    // Confirm Alpha
    const confA = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/the-lantern-quay/documents/import/confirm?confirmed=true&filename=alpha.md&role=primary_canon',
      headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'X-Expected-SHA256': hashA },
      body: DOC_ALPHA
    });
    assert.equal(confA.status, 201);
    assert.equal(confA.json.commitOutcome, COMMIT_OUTCOMES.COMMITTED_AND_DURABLE);
    assert.equal(confA.json.document.order, 0);

    // Confirm Beta inserted at explicit order 0 -> shifts Alpha to 1!
    const confB = await rawRequest({
      port,
      method: 'POST',
      path: '/api/narratives/the-lantern-quay/documents/import/confirm?confirmed=true&filename=beta.txt&role=continuity_clarification&order=0',
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Expected-SHA256': hashB },
      body: DOC_BETA
    });
    assert.equal(confB.status, 201);
    assert.deepEqual(
      confB.json.documents.map((d) => [d.id, d.order]),
      [['beta-addendum', 0], ['alpha-signal', 1]]
    );

    // Exact raw download matches byte-for-byte
    const rawRes = await rawRequest({ port, path: '/api/narratives/the-lantern-quay/documents/beta-addendum/raw' });
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.text, DOC_BETA);
    assert.equal(rawRes.headers['x-content-sha256'], hashB);

    // Add explicit relationship beta -> alpha
    const patchRel = await rawRequest({
      port,
      method: 'PATCH',
      path: '/api/narratives/the-lantern-quay/documents/beta-addendum',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        order: 1,
        relationships: [{ id: 'rel_1', type: 'clarifies', targetDocumentId: 'alpha-signal', note: 'Adds shutter rule.' }]
      })
    });
    assert.equal(patchRel.status, 200);
    assert.deepEqual(
      patchRel.json.documents.map((d) => [d.id, d.order]),
      [['alpha-signal', 0], ['beta-addendum', 1]]
    );

    // Reject self-reference
    const selfRef = await rawRequest({
      port,
      method: 'PATCH',
      path: '/api/narratives/the-lantern-quay/documents/beta-addendum',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        relationships: [{ id: 'rel_bad', type: 'clarifies', targetDocumentId: 'beta-addendum' }]
      })
    });
    assert.equal(selfRef.status, 400);
    assert.equal(selfRef.json.error.code, 'SELF_REFERENCING_RELATIONSHIP');

    // Context preserves ALL legacy keys AND adds documents[] with descriptive_only & provenance
    const ctxRes = await rawRequest({ port, path: '/api/narratives/active/context' });
    assert.equal(ctxRes.status, 200);
    assert.equal(ctxRes.json.context.worldOverview.overview.includes('Alderhaven'), true);
    assert.equal(ctxRes.json.context.characters.length, 2);
    assert.equal(ctxRes.json.context.documents.length, 2);
    assert.equal(ctxRes.json.context.documents[0].roleAuthority, 'descriptive_only');
    assert.ok(ctxRes.json.context.provenance.some((p) => p.documentId === 'beta-addendum' && p.sha256 === hashB));

    // Delete Alpha -> atomically strips dangling beta->alpha relationship & normalizes Beta to order 0
    const delA = await rawRequest({
      port,
      method: 'DELETE',
      path: '/api/narratives/the-lantern-quay/documents/alpha-signal?confirm=true'
    });
    assert.equal(delA.status, 200);
    assert.equal(delA.json.removedRelationships.length, 1);
    assert.deepEqual(delA.json.documents.map((d) => [d.id, d.order, d.relationships.length]), [['beta-addendum', 0, 0]]);
  });
});

describe('M2 v3.1 Leases, GC, 4-State Recovery, Symlinks & Reconciliation', () => {
  it('protects active reader holding r1 while writer commits r2 and GC runs, then cleans up after grace period', async () => {
    let fakeNow = 1_000_000;
    const layout = await ensureDataLayout(path.join(tempDataDir, 'isolated-lease'));
    const leaseStore = new NarrativeStore(layout, { retirementGraceMs: 300_000, now: () => fakeNow });
    const leaseService = new NarrativeService(leaseStore);
    await leaseService.ensureFirstRunSeed();

    const buf1 = Buffer.from('# Station Log\nRevision one.\n', 'utf8');
    const h1 = sha256Hex(buf1);
    await leaseService.confirmDocumentImport({
      packId: 'the-lantern-quay',
      rawBuffer: buf1,
      text: buf1.toString('utf8'),
      format: 'markdown',
      expectedSha256: h1,
      filename: 'log.md',
      docId: 'station-log'
    });

    const buf2 = Buffer.from('# Station Log\nRevision two.\n', 'utf8');
    const h2 = sha256Hex(buf2);

    // Pause Reader A right after acquiring read lease on r1
    let releasePause;
    let readerPausedResolve;
    const readerPaused = new Promise((r) => { readerPausedResolve = r; });
    leaseStore.fsHooks.afterAcquireReadLease = async () => {
      readerPausedResolve();
      await new Promise((r) => { releasePause = r; });
    };

    const readerPromise = leaseStore.withDocumentReadLease('the-lantern-quay', 'station-log', ({ rawBuffer }) => rawBuffer.toString('utf8'));
    await readerPaused;

    // Writer B commits r2 while Reader A holds r1 lease!
    const r2Res = await leaseService.confirmDocumentImport({
      packId: 'the-lantern-quay',
      rawBuffer: buf2,
      text: buf2.toString('utf8'),
      format: 'markdown',
      expectedSha256: h2,
      filename: 'log.md',
      docId: 'station-log',
      replaceExisting: true
    });
    assert.equal(r2Res.document.revision, 2);

    // Advance time PAST grace period while Reader A STILL holds lease
    fakeNow += 600_000;
    const gcWhileLeased = await leaseStore.runGcForPack('the-lantern-quay');
    assert.equal(gcWhileLeased.removed.length, 0);

    // Release Reader A -> MUST read r1 cleanly without ENOENT!
    releasePause();
    const readText = await readerPromise;
    assert.equal(readText, buf1.toString('utf8'));
    assert.equal(leaseStore.getTotalActiveReaders(), 0);

    // Now GC can safely unlink retired r1
    const gcAfterRelease = await leaseStore.runGcForPack('the-lantern-quay');
    assert.equal(gcAfterRelease.removed.length, 1);
    assert.ok(gcAfterRelease.removed[0].includes('station-log-r1-'));
  });

  it('releases reader lease on hash mismatch failure and handles post-rename dir-fsync uncertainty safely', async () => {
    const layout = await ensureDataLayout(path.join(tempDataDir, 'isolated-recover'));
    const recStore = new NarrativeStore(layout);
    const recService = new NarrativeService(recStore);
    await recService.ensureFirstRunSeed();

    const buf = Buffer.from('# Weather Sheet\nClear skies.\n', 'utf8');
    const h = sha256Hex(buf);
    const saved = await recService.confirmDocumentImport({
      packId: 'the-lantern-quay',
      rawBuffer: buf,
      text: buf.toString('utf8'),
      format: 'markdown',
      expectedSha256: h,
      filename: 'weather.md',
      docId: 'weather-sheet'
    });
    const sidecarPath = await recStore.resolveSidecarPath('the-lantern-quay', `${saved.document.id}-r1-${h.slice(0, 8)}.raw.txt`);

    // Corrupt sidecar -> hash mismatch must NOT leak reader lease
    await fs.writeFile(sidecarPath, 'corrupted!', 'utf8');
    await assert.rejects(
      () => recStore.withDocumentReadLease('the-lantern-quay', 'weather-sheet'),
      (err) => err.code === 'SIDECAR_HASH_MISMATCH'
    );
    assert.equal(recStore.getTotalActiveReaders(), 0);

    // Simulate post-rename dir fsync failure -> COMMITTED_DURABILITY_UNCERTAIN preserves sidecar!
    recStore.fsHooks.afterMetadataRename = async () => {
      throw Object.assign(new Error('Simulated dir fsync error'), { code: 'EIO' });
    };
    const buf2 = Buffer.from('# Weather Sheet\nFog rolling in.\n', 'utf8');
    const h2 = sha256Hex(buf2);
    const uncertain = await recService.confirmDocumentImport({
      packId: 'the-lantern-quay',
      rawBuffer: buf2,
      text: buf2.toString('utf8'),
      format: 'markdown',
      expectedSha256: h2,
      filename: 'weather.md',
      docId: 'weather-sheet',
      replaceExisting: true
    });
    assert.equal(uncertain.commitOutcome, COMMIT_OUTCOMES.COMMITTED_DURABILITY_UNCERTAIN);

    const newSidecarPath = await recStore.resolveSidecarPath('the-lantern-quay', `weather-sheet-r2-${h2.slice(0, 8)}.raw.txt`);
    assert.equal(await fs.readFile(newSidecarPath, 'utf8'), buf2.toString('utf8'));
  });

  it('handles startup reconciliation, corrupt metadata preservation, and symlink rejection', async () => {
    const layout = await ensureDataLayout(path.join(tempDataDir, 'isolated-reconcile'));
    const rStore = new NarrativeStore(layout);
    const docsDir = path.join(layout.narratives, 'corrupt-pack.docs');
    await fs.mkdir(docsDir, { recursive: true });
    await fs.writeFile(path.join(layout.narratives, 'corrupt-pack.json'), '{broken', 'utf8');
    await fs.writeFile(path.join(docsDir, 'doc-r1-00000000.raw.txt'), 'keep me!', 'utf8');

    const cleanDocsDir = path.join(layout.narratives, 'orphan-pack.docs');
    await fs.mkdir(cleanDocsDir, { recursive: true });
    await fs.writeFile(path.join(cleanDocsDir, '.staging-999-abc.raw.tmp'), 'partial', 'utf8');

    // Create symlinked .docs dir pointing outside root
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-outside-docs-'));
    try {
      await fs.symlink(outsideDir, path.join(layout.narratives, 'evil.docs'));
      const report = await rStore.reconcileSidecars();

      assert.equal(report.stagingRemoved, 1);
      assert.equal(report.symlinksRemoved, 1);
      assert.equal(report.orphanDirsRemoved, 1);
      assert.deepEqual(report.corruptPacksPreserved, ['corrupt-pack']);
      // Corrupt pack's sidecar MUST remain untouched!
      assert.equal(await fs.readFile(path.join(docsDir, 'doc-r1-00000000.raw.txt'), 'utf8'), 'keep me!');
      // Outside dir untouched
      assert.equal((await fs.stat(outsideDir)).isDirectory(), true);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent inserts with unique dense ordering 0..n-1 and preserves deep-frozen context', async () => {
    const imports = ['One', 'Two', 'Three'].map((label) => {
      const buf = Buffer.from(`# Doc ${label}\nContent ${label}.\n`, 'utf8');
      return service.confirmDocumentImport({
        packId: 'the-lantern-quay',
        rawBuffer: buf,
        text: buf.toString('utf8'),
        format: 'markdown',
        expectedSha256: sha256Hex(buf),
        filename: `${label.toLowerCase()}.md`
      });
    });

    await Promise.all(imports);
    const ctx = await getNarrativeContext(service);
    assert.equal(ctx.documents.length, 3);
    assert.deepEqual(ctx.documents.map((d) => d.order), [0, 1, 2]);
    assert.equal(Object.isFrozen(ctx.documents), true);
    assert.equal(Object.isFrozen(ctx.documents[0]), true);
    assert.equal(ctx.documents[0].roleAuthority, 'descriptive_only');

    // Also verify no-clobber parseDocumentRaw sanity on stored docs
    const sampleBuf = Buffer.from('# Quick Check\nLine.\n', 'utf8');
    assert.equal(parseDocumentRaw(sampleBuf, { sourceFormat: 'markdown' }).sections.length, 1);
  });
});
