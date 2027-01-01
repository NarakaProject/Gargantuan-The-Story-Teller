import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { getDocumentExcerpts } from '../../narratives/context-provider.js';
import { NarrativeService } from '../../narratives/service.js';
import { createOllamaAdapter } from '../../providers/adapters/ollama.js';
import { ProviderConfigStore } from '../../providers/config-store.js';
import { ProviderOrchestrator } from '../../providers/orchestrator.js';
import { NarrativeStore } from '../../storage/narratives-store.js';
import { ensureDataLayout } from '../../storage/paths.js';
import { VaultService } from '../../vault/service.js';

function makeJsonResponse(obj, { status = 200 } = {}) {
  return new Response(Buffer.from(JSON.stringify(obj), 'utf8'), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

describe('M5.0 — Task-Neutral executeStructured() & Bounded Document Excerpt Reader', () => {
  const dirs = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      await fs.rm(dirs.pop(), { recursive: true, force: true });
    }
  });

  it('executes task-neutral prompts on vault-locked local Ollama without character integration schema coupling', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m50-orch-'));
    dirs.push(tmp);
    const layout = await ensureDataLayout(tmp);
    const configStore = new ProviderConfigStore(layout);
    await configStore.load();
    await configStore.updateProviderConfig('ollama', {
      enabled: true,
      makeActive: true,
      baseUrl: 'http://localhost:11434',
      modelId: 'story-local:q4'
    });
    const vault = new VaultService(layout, { kdfOverride: { N: 16384 } });
    await vault.init();

    const fakeOllama = createOllamaAdapter({
      fetchImpl: async () => makeJsonResponse({
        done: true,
        done_reason: 'stop',
        message: { role: 'assistant', content: '{"narration":"Rain hammers the tin roof.","mood":"tense"}' },
        prompt_eval_count: 15,
        eval_count: 12
      })
    });

    const orch = new ProviderOrchestrator(vault, configStore, {
      adapters: new Map([['ollama', fakeOllama]])
    });

    const res = await orch.executeStructured({
      requestId: 'req_m50_story',
      task: 'narrative_turn',
      prompt: {
        system: 'You are a narrator.',
        user: 'Player looks outside.',
        promptVersion: 'narrative_turn_v1',
        contextManifestHash: 'abc123'
      },
      parseOutput: (rawText) => ({ output: JSON.parse(rawText), warnings: [] })
    });

    assert.equal(res.status, 'ok');
    assert.equal(res.meta.task, 'narrative_turn');
    assert.equal(res.meta.providerId, 'ollama');
    assert.equal(res.meta.credentialId, null);
    assert.equal(res.output.narration, 'Rain hammers the tin roof.');
    assert.equal(res.output.characterId, undefined);
  });

  it('retrieves deterministic, provenance-tagged, hash-verified excerpts from .docs sidecars without mutating canon', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m50-docs-'));
    dirs.push(tmp);
    const layout = await ensureDataLayout(tmp);
    const store = new NarrativeStore(layout);
    const service = new NarrativeService(store);
    await service.ensureFirstRunSeed();

    const docText = [
      '# Harbor Rules',
      'Curfew begins at midnight across all northern piers.',
      '',
      '# Brass Signal Tower',
      'The signal tower operator Clara keeps the spare key inside the weather box.',
      '',
      '# Old Ferry Schedule',
      'Ferries cross only when fog visibility exceeds forty meters.'
    ].join('\n');
    const rawBuf = Buffer.from(docText, 'utf8');
    const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');

    await service.confirmDocumentImport({
      packId: 'the-lantern-quay',
      rawBuffer: rawBuf,
      text: docText,
      format: 'markdown',
      expectedSha256: sha256,
      filename: 'station-guide.md',
      title: 'Station Guide',
      role: 'supplement'
    });

    const excerpts = await getDocumentExcerpts(store, 'the-lantern-quay', {
      query: 'Ask Clara about the brass signal tower key',
      maxExcerpts: 2,
      maxBytes: 400
    });

    assert.equal(excerpts.length, 2);
    assert.equal(excerpts[0].sectionTitle, 'Brass Signal Tower');
    assert.equal(excerpts[0].documentId, 'station-guide');
    assert.equal(excerpts[0].roleAuthority, 'descriptive_only');
    assert.ok(excerpts[0].text.includes('Clara keeps the spare key'));
    const expectedHash = crypto.createHash('sha256').update(excerpts[0].text, 'utf8').digest('hex');
    assert.equal(excerpts[0].excerptSha256, expectedHash);
    assert.ok(excerpts[0].score > excerpts[1].score);
    // Strict deterministic tie-breaking on repeated call
    const excerpts2 = await getDocumentExcerpts(store, 'the-lantern-quay', {
      query: 'Ask Clara about the brass signal tower key',
      maxExcerpts: 2,
      maxBytes: 400
    });
    assert.deepEqual(excerpts2, excerpts);

    // Total returned UTF-8 bytes strictly capped
    const capped = await getDocumentExcerpts(store, 'the-lantern-quay', {
      query: 'tower',
      maxBytes: 120,
      maxExcerpts: 5
    });
    const totalBytes = capped.reduce((sum, e) => sum + Buffer.byteLength(e.text, 'utf8'), 0);
    assert.ok(totalBytes <= 120);
  });
});
