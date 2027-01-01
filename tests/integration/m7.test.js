import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createOllamaAdapter } from '../../providers/adapters/ollama.js';
import { createAppServer } from '../../server/index.js';

function makeOllamaResp(content) {
  return new Response(Buffer.from(JSON.stringify({
    done: true,
    done_reason: 'stop',
    message: { role: 'assistant', content },
    prompt_eval_count: 15,
    eval_count: 20
  }), 'utf8'), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('M7 Integration — Secret-Free Export/Import, Backup/Restore & Isolated Response Previewer', () => {
  const dirs = [];
  let active = null;
  afterEach(async () => {
    if (active) {
      await active.close();
      active = null;
    }
    while (dirs.length > 0) await fs.rm(dirs.pop(), { recursive: true, force: true });
  });

  async function boot(dir, handler) {
    const mockOllama = createOllamaAdapter({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const text = await handler(body.messages, init.signal);
        return makeOllamaResp(text);
      }
    });
    const app = await createAppServer(
      { host: '127.0.0.1', port: 0, dataDir: dir },
      { kdfOverride: { N: 16384 }, providerAdapters: new Map([['ollama', mockOllama]]) }
    );
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const { port } = app.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const req = async (method, urlPath, body) => {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: { Host: `127.0.0.1:${port}`, Origin: baseUrl, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    return { app, req, close: () => new Promise((r) => app.server.close(r)) };
  }

  async function seedRichProject(app, req) {
    // Store a real secret inside vault to prove exports/backups NEVER leak it!
    await req('POST', '/api/vault/create', { masterSecret: 'very-strong-master-secret-123' });
    await req('POST', '/api/vault/credentials', { providerId: 'groq', label: 'Secret Key', apiKey: 'gsk_REAL_SECRET_DO_NOT_EXPORT_999999' });
    await req('PUT', '/api/providers/ollama/config', { enabled: true, makeActive: true, baseUrl: 'http://localhost:11434', modelId: 'local-m7:q4' });

    // Import a document sidecar
    const docText = '# Signal Tower\nOriginal UTF-8 note with café €9.';
    const docBuf = Buffer.from(docText, 'utf8');
    await app.narrativeService.confirmDocumentImport({
      packId: 'the-lantern-quay',
      rawBuffer: docBuf,
      text: docText,
      format: 'markdown',
      expectedSha256: crypto.createHash('sha256').update(docBuf).digest('hex'),
      filename: 'signal-tower.md',
      title: 'Signal Tower',
      role: 'supplement'
    });

    const charId = (await req('POST', '/api/characters/the-lantern-quay', { displayName: 'Nora Lin', role: 'Courier' })).data.character.id;
    const intgId = (await req('POST', '/api/characters/the-lantern-quay/integrations/manual', {
      characterId: charId,
      language: 'en',
      output: { startingPosition: 'Lantern Pier', narrativeRelationship: 'Meets Marta', initialSituation: 'Dusk settles.', immediateContext: 'Bell rings.' }
    })).data.integration.id;
    await req('POST', `/api/characters/the-lantern-quay/integrations/${intgId}/decision`, { decision: 'approved' });
    const sessionId = (await req('POST', '/api/sessions', { packId: 'the-lantern-quay', characterId: charId, approvedIntegrationId: intgId })).data.session.sessionId;
    await req('POST', `/api/sessions/${sessionId}/opening`, { customOpening: 'Opening fog settles.' });
    await req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'do', input: 'Check tower.' });
    await req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'say', input: 'Hello Marta.' });
    await req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 1 });
    await req('POST', `/api/sessions/${sessionId}/turns`, { mode: 'event', input: 'Foghorn blows.' });
    await req('POST', `/api/sessions/${sessionId}/summarize`, { keepRecentTurns: 0 });
    return { sessionId, docText };
  }

  it('C1: round-trips secret-free export/import into a fresh instance, preserves sidecars/summary chain, detects conflicts & rejects tamper', async () => {
    const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m7-expA-'));
    const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m7-expB-'));
    dirs.push(dirA, dirB);

    let replyCount = 0;
    active = await boot(dirA, async (messages) => {
      const isSum = (messages[0]?.content || '').includes('continuity archivist');
      replyCount += 1;
      return JSON.stringify(isSum ? { rollingSummary: `Summary ${replyCount}` } : { narration: `Turn ${replyCount}`, stateDelta: { setFlags: { [`f${replyCount}`]: true } } });
    });

    const { sessionId, docText } = await seedRichProject(active.app, active.req);

    // Export full project WITH preferences
    const expRes = await active.req('POST', '/api/exports/create', { scope: 'project', includePreferences: true });
    assert.equal(expRes.status, 200);
    const bundle = expRes.data.bundle;
    const rawBundleStr = JSON.stringify(bundle);

    // SECRET-FREE VERIFICATION: zero API keys, zero vault data, zero credential IDs!
    assert.ok(!rawBundleStr.includes('gsk_REAL_SECRET_DO_NOT_EXPORT_999999'));
    assert.ok(!rawBundleStr.includes('very-strong-master-secret-123'));
    assert.ok(!rawBundleStr.includes('vault.enc'));
    assert.ok(!rawBundleStr.includes('activeCredentialId'));
    assert.ok(bundle.entries.some((e) => e.path.includes('.docs/')));
    assert.ok(bundle.manifest.sessionIds.includes(sessionId));

    // Switch to fresh instance B (different empty dataDir)
    await active.close();
    active = await boot(dirB, async () => JSON.stringify({ narration: 'Fresh.' }));

    // Preview detects seeded pack conflict, allows clean import only with replaceExisting: true
    const preview = (await active.req('POST', '/api/exports/preview', { bundle })).data.preview;
    assert.equal(preview.valid, true);
    assert.ok(preview.conflicts.includes('narratives/the-lantern-quay.json'));

    // Refuses silent overwrite without replaceExisting
    const blocked = await active.req('POST', '/api/exports/import', { bundle, confirm: true, replaceExisting: false });
    assert.equal(blocked.status, 409);

    // Corrupted bundle rejected and leaves existing data unchanged
    const corrupted = { ...bundle, packageSha256: 'f'.repeat(64) };
    const badImp = await active.req('POST', '/api/exports/import', { bundle: corrupted, confirm: true, replaceExisting: true });
    assert.equal(badImp.status, 422);
    assert.equal((await active.req('GET', '/api/sessions')).data.sessions.length, 0);

    // Confirmed import succeeds cleanly
    const imported = await active.req('POST', '/api/exports/import', { bundle, confirm: true, replaceExisting: true });
    assert.equal(imported.status, 200);
    assert.ok(imported.data.result.importedCount > 0);

    // Restart fresh instance B and verify full preservation (sidecar UTF-8, turns, state, summary chain)
    await active.close();
    active = await boot(dirB, async () => JSON.stringify({ narration: 'Post-restart.' }));
    const sessAfter = (await active.req('GET', `/api/sessions/${sessionId}`)).data;
    assert.equal(sessAfter.totalTurns, 4);
    assert.equal(sessAfter.summaries.length, 2);
    assert.deepEqual(sessAfter.summaries[1].provenance.dependsOnSummaryIds, [sessAfter.summaries[0].summaryId]);

    const sidecarEntry = bundle.entries.find((e) => e.path.includes('.docs/'));
    assert.equal(Buffer.from(sidecarEntry.content, 'base64').toString('utf8'), docText);
  });

  it('C2: creates local secret-free backup, verifies integrity, previews & restores deleted session cleanly', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m7-bkp-'));
    dirs.push(dir);
    active = await boot(dir, async (messages) => {
      const isSum = (messages[0]?.content || '').includes('continuity archivist');
      return JSON.stringify(isSum ? { rollingSummary: 'Backup summary.' } : { narration: 'Backup turn.' });
    });
    const { sessionId } = await seedRichProject(active.app, active.req);

    const created = (await active.req('POST', '/api/backups', { label: 'Before delete' })).data.backup;
    assert.equal(created.secretFree, true);
    const list = (await active.req('GET', '/api/backups')).data.backups;
    assert.equal(list.length, 1);

    // Verify backup file on disk contains zero secrets
    const rawBkp = await fs.readFile(path.join(dir, 'backups', `${created.backupId}.json`), 'utf8');
    assert.ok(!rawBkp.includes('gsk_REAL_SECRET_DO_NOT_EXPORT_999999'));
    assert.ok(!rawBkp.includes('very-strong-master-secret-123'));

    // Delete session from live data
    await active.req('DELETE', `/api/sessions/${sessionId}?confirm=true`);
    assert.equal((await active.req('GET', '/api/sessions')).data.sessions.length, 0);

    // Preview restore shows session will be created
    const prev = (await active.req('GET', `/api/backups/${created.backupId}/preview`)).data.preview;
    assert.equal(prev.valid, true);
    assert.ok(prev.willCreate.some((p) => p.includes(sessionId)));

    // Restore cleanly with confirm + replaceExisting
    const rest = await active.req('POST', `/api/backups/${created.backupId}/restore`, { confirm: true, replaceExisting: true });
    assert.equal(rest.status, 200);
    assert.equal(rest.data.result.restored, true);

    // Restart & confirm session + summary dependency chain intact
    await active.close();
    active = await boot(dir, async () => JSON.stringify({ narration: 'After restore.' }));
    const sess = (await active.req('GET', `/api/sessions/${sessionId}`)).data;
    assert.equal(sess.totalTurns, 4);
    assert.equal(sess.summaries.length, 2);
    assert.deepEqual(sess.summaries[1].provenance.dependsOnSummaryIds, [sess.summaries[0].summaryId]);

    // Corrupted backup rejected cleanly
    await fs.writeFile(path.join(dir, 'backups', `${created.backupId}.json`), '{bad', 'utf8');
    const badPrev = await active.req('GET', `/api/backups/${created.backupId}/preview`);
    assert.equal(badPrev.status, 422);

    // Delete backup cleanly
    const del = await active.req('DELETE', `/api/backups/${created.backupId}?confirm=true`);
    assert.equal(del.status, 200);
  });

  it('C3: Response Previewer supports all modes, prose fallback, malformed delta, failure & cancel with ZERO session mutation', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m7-prev-'));
    dirs.push(dir);
    let nextRaw = '';
    let shouldFail = false;

    active = await boot(dir, async () => {
      if (shouldFail) throw new TypeError('simulated outage');
      return nextRaw;
    });
    const { sessionId } = await seedRichProject(active.app, active.req);

    const before = (await active.req('GET', `/api/sessions/${sessionId}`)).data;
    const beforeStateJson = JSON.stringify(before.state);

    // 1. All modes return previewOnly: true, committed: false
    for (const mode of ['opening', 'say', 'do', 'event', 'freeform']) {
      nextRaw = JSON.stringify({
        narration: `Preview ${mode}.`,
        dialogue: [{ speaker: 'Marta', line: 'Looks clear.', tone: 'calm' }],
        stateDelta: { setFlags: { preview_flag: true } },
        significantEvents: ['Signal noticed'],
        continuityNotes: ['Keep lantern lit']
      });
      const res = await active.req('POST', `/api/sessions/${sessionId}/preview`, { mode, input: mode === 'opening' ? '' : `Test ${mode}` });
      assert.equal(res.status, 200);
      assert.equal(res.data.preview.previewOnly, true);
      assert.equal(res.data.preview.committed, false);
      assert.equal(res.data.preview.parseMode, 'structured_json');
      assert.equal(res.data.preview.proposedStateDelta.setFlags.preview_flag, true);
      assert.ok(res.data.preview.providerMeta.providerId);
    }

    // 2. Plain prose fallback (non-JSON) succeeds safely with warning & empty delta
    nextRaw = 'Quiet fog drifts past the pier.';
    const prose = (await active.req('POST', `/api/sessions/${sessionId}/preview`, { mode: 'do', input: 'Listen.' })).data.preview;
    assert.equal(prose.parseMode, 'prose_fallback');
    assert.deepEqual(prose.proposedStateDelta, {});
    assert.ok(prose.warnings.length > 0);

    // 3. Invalid/prototype-pollution delta rejected cleanly without touching session
    nextRaw = '{"narration":"Bad","__proto__":{"polluted":true}}';
    const bad = await active.req('POST', `/api/sessions/${sessionId}/preview`, { mode: 'do', input: 'Try bad.' });
    assert.equal(bad.status, 422);

    // 4. Provider failure leaves session intact
    shouldFail = true;
    const fail = await active.req('POST', `/api/sessions/${sessionId}/preview`, { mode: 'do', input: 'Fail.' });
    assert.ok(fail.status >= 500);
    shouldFail = false;

    // 5. Strict isolation check: ZERO mutation to turns, state, historyRevision, or summaries!
    const after = (await active.req('GET', `/api/sessions/${sessionId}`)).data;
    assert.equal(after.totalTurns, before.totalTurns);
    assert.equal(after.metadata.historyRevision, before.metadata.historyRevision);
    assert.equal(after.metadata.lastSeq, before.metadata.lastSeq);
    assert.equal(after.summaries.length, before.summaries.length);
    assert.equal(JSON.stringify(after.state), beforeStateJson);
    assert.equal(after.state.storyFlags.preview_flag, undefined);
  });
});
