import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { ensureDir } from './paths.js';

/**
 * Append-oriented JSONL storage with checksums and interrupted-write recovery.
 */

function computeChecksum(recordWithoutChecksum) {
  const canonical = JSON.stringify(recordWithoutChecksum);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Append a single record to a JSONL file.
 * @param {string} filePath
 * @param {Record<string, any>} record
 * @param {{ mode?: number }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function appendJsonl(filePath, record, options = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new TypeError('JSONL record must be a plain object.');
  }
  const mode = options.mode ?? 0o600;
  const target = path.resolve(filePath);
  await ensureDir(path.dirname(target), 0o700);

  let seq = record.seq;
  if (!Number.isInteger(seq) || seq <= 0) {
    const existing = await readJsonl(target, { recover: true });
    seq = existing.lastSeq + 1;
  }

  const { checksum: _ignored, ...rest } = record;
  const payload = {
    seq,
    ts: typeof rest.ts === 'string' ? rest.ts : new Date().toISOString(),
    ...rest
  };
  const checksum = computeChecksum(payload);
  const fullRecord = { ...payload, checksum };
  const line = `${JSON.stringify(fullRecord)}\n`;

  const handle = await fs.open(target, 'a+', mode);
  try {
    const stat = await handle.stat();
    let prefix = '';
    if (stat.size > 0) {
      const tail = Buffer.alloc(1);
      await handle.read(tail, 0, 1, stat.size - 1);
      if (tail[0] !== 0x0a) {
        prefix = '\n';
      }
    }
    await handle.writeFile(`${prefix}${line}`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }

  if (process.platform !== 'win32') {
    await fs.chmod(target, mode).catch(() => {});
  }

  return fullRecord;
}

/**
 * Read and validate all records from a JSONL file.
 * Detects truncated/corrupted trailing lines from interrupted writes without losing valid entries.
 * @param {string} filePath
 * @param {{ recover?: boolean, verifyChecksums?: boolean }} [options]
 * @returns {Promise<{
 *   records: Record<string, any>[],
 *   lastSeq: number,
 *   recovered: boolean,
 *   corruptLines: Array<{ lineNumber: number, reason: string, rawLength: number }>,
 *   warnings: string[]
 * }>}
 */
export async function readJsonl(filePath, options = {}) {
  const recover = options.recover ?? true;
  const verifyChecksums = options.verifyChecksums ?? true;

  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { records: [], lastSeq: 0, recovered: false, corruptLines: [], warnings: [] };
    }
    throw error;
  }

  const lines = raw.split('\n');
  const records = [];
  const corruptLines = [];
  const warnings = [];
  let lastSeq = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim().length === 0) continue;

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      const entry = { lineNumber: i + 1, reason: 'invalid_json', rawLength: line.length };
      corruptLines.push(entry);
      if (!recover) {
        throw new Error(`Corrupt JSONL at line ${i + 1}: invalid JSON.`);
      }
      warnings.push(`Skipped corrupt JSONL line ${i + 1} (invalid JSON).`);
      continue;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      corruptLines.push({ lineNumber: i + 1, reason: 'non_object_record', rawLength: line.length });
      if (!recover) {
        throw new Error(`Corrupt JSONL at line ${i + 1}: expected JSON object.`);
      }
      warnings.push(`Skipped corrupt JSONL line ${i + 1} (expected JSON object).`);
      continue;
    }

    if (verifyChecksums && typeof parsed.checksum === 'string') {
      const { checksum, ...withoutChecksum } = parsed;
      const expected = computeChecksum(withoutChecksum);
      if (checksum !== expected) {
        corruptLines.push({ lineNumber: i + 1, reason: 'checksum_mismatch', rawLength: line.length });
        if (!recover) {
          throw new Error(`Corrupt JSONL at line ${i + 1}: checksum mismatch.`);
        }
        warnings.push(`Skipped corrupt JSONL line ${i + 1} (checksum mismatch).`);
        continue;
      }
    }

    records.push(parsed);
    if (Number.isInteger(parsed.seq) && parsed.seq > lastSeq) {
      lastSeq = parsed.seq;
    }
  }

  return {
    records,
    lastSeq,
    recovered: corruptLines.length > 0,
    corruptLines,
    warnings
  };
}

/**
 * Repair a JSONL file containing corrupt/truncated lines by backing up the original
 * and atomically rewriting only verified valid records.
 * @param {string} filePath
 * @returns {Promise<{ repaired: boolean, backupPath: string | null, keptCount: number, droppedCount: number }>}
 */
export async function repairJsonl(filePath) {
  const target = path.resolve(filePath);
  const result = await readJsonl(target, { recover: true, verifyChecksums: true });
  if (!result.recovered) {
    return { repaired: false, backupPath: null, keptCount: result.records.length, droppedCount: 0 };
  }

  const backupPath = `${target}.${Date.now()}.bak`;
  const rawOriginal = await fs.readFile(target);
  await writeFileAtomic(backupPath, rawOriginal, { mode: 0o600 });

  const rebuilt = result.records.map((r) => JSON.stringify(r)).join('\n');
  await writeFileAtomic(target, rebuilt.length > 0 ? `${rebuilt}\n` : '', { mode: 0o600 });

  return {
    repaired: true,
    backupPath,
    keptCount: result.records.length,
    droppedCount: result.corruptLines.length
  };
}
