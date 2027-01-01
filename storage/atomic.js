import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureDir } from './paths.js';

/**
 * Atomic file persistence helpers.
 * Writes to a unique sibling temporary file, fsyncs, closes, then renames into place
 * so interrupted writes cannot truncate or corrupt the target file.
 */

/**
 * fsync a directory after rename so directory entries are durable.
 * @param {string} dirPath
 * @param {boolean} [strict]
 */
export async function syncDirectory(dirPath, strict = false) {
  let handle;
  try {
    handle = await fs.open(dirPath, 'r');
    await handle.sync();
  } catch (error) {
    if (strict) throw error;
    // Best-effort when strict mode is disabled.
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Atomically write text or Buffer content to filePath.
 * Attaches `error.phase = 'before_rename' | 'after_rename'` on failure so callers
 * can distinguish pre-commit errors from post-rename durability uncertainty.
 * @param {string} filePath
 * @param {string | Buffer} content
 * @param {{ mode?: number, strictDirSync?: boolean, afterRenameHook?: () => Promise<void> }} [options]
 * @returns {Promise<void>}
 */
export async function writeFileAtomic(filePath, content, options = {}) {
  const mode = options.mode ?? 0o600;
  const strictDirSync = options.strictDirSync === true;
  const target = path.resolve(filePath);
  const dir = path.dirname(target);
  await ensureDir(dir, 0o700);

  const unique = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tempPath = path.join(dir, `.${path.basename(target)}.${unique}.tmp`);

  let handle;
  let renamed = false;
  try {
    const flags =
      fs.constants?.O_WRONLY !== undefined && fs.constants?.O_NOFOLLOW !== undefined
        ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW
        : 'wx';
    handle = await fs.open(tempPath, flags, mode);
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;

    if (process.platform !== 'win32') {
      await fs.chmod(tempPath, mode).catch(() => {});
    }

    await fs.rename(tempPath, target);
    renamed = true;

    if (typeof options.afterRenameHook === 'function') {
      await options.afterRenameHook();
    }
    await syncDirectory(dir, strictDirSync);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    if (!renamed) {
      await fs.unlink(tempPath).catch(() => {});
    }
    if (error && typeof error === 'object') {
      error.phase = renamed ? 'after_rename' : 'before_rename';
    }
    throw error;
  }
}

/**
 * Atomically serialize and write a JSON value with stable formatting.
 * @param {string} filePath
 * @param {unknown} value
 * @param {{ mode?: number, spaces?: number, strictDirSync?: boolean, afterRenameHook?: () => Promise<void> }} [options]
 */
export async function writeJsonAtomic(filePath, value, options = {}) {
  const spaces = options.spaces ?? 2;
  const serialized = `${JSON.stringify(value, null, spaces)}\n`;
  await writeFileAtomic(filePath, serialized, {
    mode: options.mode ?? 0o600,
    strictDirSync: options.strictDirSync,
    afterRenameHook: options.afterRenameHook
  });
}

export function isPostRenameError(error) {
  return Boolean(error && typeof error === 'object' && error.phase === 'after_rename');
}

/**
 * Read and parse a JSON file. Returns fallback when file does not exist (if provided).
 * Throws on invalid JSON so corruption is never silently swallowed.
 * @param {string} filePath
 * @param {unknown} [fallback]
 * @returns {Promise<any>}
 */
export async function readJson(filePath, fallback = undefined) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error && error.code === 'ENOENT' && fallback !== undefined) {
      return fallback;
    }
    throw error;
  }
}
