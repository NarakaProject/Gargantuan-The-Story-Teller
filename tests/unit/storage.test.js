import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { readJson, writeFileAtomic, writeJsonAtomic } from '../../storage/atomic.js';
import { appendJsonl, readJsonl, repairJsonl } from '../../storage/jsonl.js';
import {
  PathSecurityError,
  assertNoSymlinkEscape,
  assertSafeSegment,
  ensureDataLayout,
  resolveInside
} from '../../storage/paths.js';

let tempRoot;

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m1-storage-'));
});

afterEach(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

describe('storage/paths', () => {
  it('accepts valid segments and rejects traversal attempts', () => {
    assert.equal(assertSafeSegment('nar_123-abc.json'), 'nar_123-abc.json');
    for (const bad of ['', '.', '..', '../secret', 'a/b', 'a\\b', 'foo\0bar', 'foo..bar']) {
      assert.throws(() => assertSafeSegment(bad), PathSecurityError);
    }
  });

  it('resolves strictly inside root and blocks escapes', () => {
    const inside = resolveInside(tempRoot, 'sessions', 'abc.json');
    assert.equal(inside, path.join(tempRoot, 'sessions', 'abc.json'));

    assert.throws(() => resolveInside(tempRoot, '../escape.txt'), PathSecurityError);
    assert.throws(() => resolveInside(tempRoot, '/etc/passwd'), PathSecurityError);
    assert.throws(() => resolveInside(tempRoot, 'a\\..\\b'), PathSecurityError);
    assert.throws(() => resolveInside(tempRoot, 'ok\0bad'), PathSecurityError);
  });

  it('detects symlink escapes outside storage root', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-outside-'));
    try {
      const outsideFile = path.join(outsideDir, 'secret.txt');
      await fs.writeFile(outsideFile, 'secret');
      const linkPath = path.join(tempRoot, 'evil-link');
      await fs.symlink(outsideFile, linkPath);

      await assert.rejects(() => assertNoSymlinkEscape(tempRoot, linkPath), PathSecurityError);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('creates data layout with restrictive POSIX directory permissions', async () => {
    const dataDir = path.join(tempRoot, 'data');
    const layout = await ensureDataLayout(dataDir);
    for (const dir of Object.values(layout)) {
      const stat = await fs.stat(dir);
      assert.equal(stat.isDirectory(), true);
      if (process.platform !== 'win32') {
        assert.equal(stat.mode & 0o777, 0o700);
      }
    }
  });
});

describe('storage/atomic', () => {
  it('writes atomically with restrictive mode and leaves no temp files', async () => {
    const target = path.join(tempRoot, 'config', 'settings.json');
    await writeJsonAtomic(target, { uiLanguage: 'en', count: 1 });
    await writeJsonAtomic(target, { uiLanguage: 'id', count: 2 });

    const loaded = await readJson(target);
    assert.deepEqual(loaded, { uiLanguage: 'id', count: 2 });

    const files = await fs.readdir(path.dirname(target));
    assert.deepEqual(files, ['settings.json']);

    if (process.platform !== 'win32') {
      const stat = await fs.stat(target);
      assert.equal(stat.mode & 0o777, 0o600);
    }
  });

  it('returns fallback on ENOENT but throws on corrupt JSON', async () => {
    const missing = path.join(tempRoot, 'missing.json');
    assert.deepEqual(await readJson(missing, { ok: false }), { ok: false });

    const corrupt = path.join(tempRoot, 'corrupt.json');
    await writeFileAtomic(corrupt, '{bad json');
    await assert.rejects(() => readJson(corrupt));
  });
});

describe('storage/jsonl', () => {
  it('appends ordered records with verified checksums', async () => {
    const logPath = path.join(tempRoot, 'events.jsonl');
    const r1 = await appendJsonl(logPath, { role: 'player', type: 'say', content: 'Hello' });
    const r2 = await appendJsonl(logPath, { role: 'ai', type: 'narrative', content: 'The wind shifts.' });

    assert.equal(r1.seq, 1);
    assert.equal(r2.seq, 2);
    assert.equal(typeof r1.checksum, 'string');

    const result = await readJsonl(logPath);
    assert.equal(result.recovered, false);
    assert.equal(result.lastSeq, 2);
    assert.equal(result.records.length, 2);
    assert.equal(result.records[0].content, 'Hello');
    assert.equal(result.records[1].content, 'The wind shifts.');
  });

  it('recovers valid entries when trailing line is truncated by interrupted write', async () => {
    const logPath = path.join(tempRoot, 'events.jsonl');
    await appendJsonl(logPath, { role: 'player', type: 'do', content: 'Open the ledger' });
    await appendJsonl(logPath, { role: 'ai', type: 'event', content: 'Dust rises from the pages.' });

    // Simulate crash mid-write
    await fs.appendFile(logPath, '{"seq":3,"role":"ai","content":"trunc', 'utf8');

    const result = await readJsonl(logPath, { recover: true });
    assert.equal(result.recovered, true);
    assert.equal(result.records.length, 2);
    assert.equal(result.lastSeq, 2);
    assert.equal(result.corruptLines.length, 1);
    assert.equal(result.corruptLines[0].reason, 'invalid_json');

    // Subsequent append continues cleanly from seq 3
    const r3 = await appendJsonl(logPath, { role: 'player', type: 'say', content: 'Who wrote this?' });
    assert.equal(r3.seq, 3);

    // Repair creates backup and leaves clean file
    const repaired = await repairJsonl(logPath);
    assert.equal(repaired.repaired, true);
    assert.equal(repaired.keptCount, 3);
    assert.equal(repaired.droppedCount, 1);
    const stat = await fs.stat(repaired.backupPath);
    assert.equal(stat.isFile(), true);

    const after = await readJsonl(logPath, { recover: false });
    assert.equal(after.records.length, 3);
    assert.equal(after.recovered, false);
  });

  it('detects tampered record via checksum mismatch', async () => {
    const logPath = path.join(tempRoot, 'events.jsonl');
    const r1 = await appendJsonl(logPath, { role: 'player', type: 'say', content: 'Original' });
    const tampered = { ...r1, content: 'Tampered' };
    await fs.writeFile(logPath, `${JSON.stringify(tampered)}\n`, 'utf8');

    const result = await readJsonl(logPath, { recover: true, verifyChecksums: true });
    assert.equal(result.recovered, true);
    assert.equal(result.records.length, 0);
    assert.equal(result.corruptLines[0].reason, 'checksum_mismatch');
  });
});
