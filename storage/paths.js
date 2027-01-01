import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Safe storage path utilities protecting against path traversal and symlink escapes.
 */

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export class PathSecurityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PathSecurityError';
    this.code = 'PATH_TRAVERSAL_DENIED';
    this.statusCode = 400;
  }
}

/**
 * Validate a single path segment (ID or filename) so it cannot escape its parent directory.
 * @param {string} segment
 * @param {string} [label]
 * @returns {string}
 */
export function assertSafeSegment(segment, label = 'path segment') {
  if (typeof segment !== 'string' || segment.length === 0) {
    throw new PathSecurityError(`Invalid empty ${label}.`);
  }
  if (
    segment === '.' ||
    segment === '..' ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment.includes('\0') ||
    segment.includes('..') ||
    !SAFE_SEGMENT_RE.test(segment)
  ) {
    throw new PathSecurityError(`Rejected unsafe ${label}.`);
  }
  return segment;
}

/**
 * Resolve one or more relative segments strictly inside rootDir.
 * Checks lexical containment and throws PathSecurityError on escape attempts.
 * @param {string} rootDir
 * @param {...string} segments
 * @returns {string}
 */
export function resolveInside(rootDir, ...segments) {
  if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
    throw new PathSecurityError('Root directory must be a non-empty string.');
  }
  const resolvedRoot = path.resolve(rootDir);

  for (const raw of segments) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0')) {
      throw new PathSecurityError('Invalid path component.');
    }
    if (path.isAbsolute(raw)) {
      throw new PathSecurityError('Absolute path components are not allowed.');
    }
    const parts = raw.split(/[/\\]+/);
    for (const part of parts) {
      if (part === '..') {
        throw new PathSecurityError('Parent directory traversal is not allowed.');
      }
    }
  }

  const candidate = path.resolve(resolvedRoot, ...segments);
  const relative = path.relative(resolvedRoot, candidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new PathSecurityError('Resolved path escapes storage root.');
  }
  return candidate;
}

/**
 * Verify that an existing path (or its nearest existing ancestor) does not escape rootDir via symlinks.
 * @param {string} rootDir
 * @param {string} candidatePath
 * @returns {Promise<string>}
 */
export async function assertNoSymlinkEscape(rootDir, candidatePath) {
  const realRoot = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
  let probe = path.resolve(candidatePath);
  const trailing = [];

  while (true) {
    try {
      const realProbe = await fs.realpath(probe);
      const reconstructed = path.resolve(realProbe, ...trailing.reverse());
      const relative = path.relative(realRoot, reconstructed);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new PathSecurityError('Symlink path escapes storage root.');
      }
      return reconstructed;
    } catch (error) {
      if (error instanceof PathSecurityError) throw error;
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new PathSecurityError('Could not validate storage path.');
      }
      trailing.push(path.basename(probe));
      probe = parent;
    }
  }
}

/**
 * Ensure a directory exists with restrictive POSIX permissions (0o700 by default).
 * @param {string} dirPath
 * @param {number} [mode]
 */
export async function ensureDir(dirPath, mode = 0o700) {
  await fs.mkdir(dirPath, { recursive: true, mode });
  if (process.platform !== 'win32') {
    await fs.chmod(dirPath, mode).catch(() => {});
  }
}

/**
 * Initialize the local-first data directory layout without overwriting existing data.
 * @param {string} dataDir
 * @returns {Promise<Record<string, string>>}
 */
export async function ensureDataLayout(dataDir) {
  const root = path.resolve(dataDir);
  const dirs = {
    root,
    narratives: resolveInside(root, 'narratives'),
    characters: resolveInside(root, 'characters'),
    vault: resolveInside(root, 'vault'),
    sessions: resolveInside(root, 'sessions'),
    exports: resolveInside(root, 'exports'),
    config: resolveInside(root, 'config'),
    logs: resolveInside(root, 'logs')
  };

  for (const dir of Object.values(dirs)) {
    await ensureDir(dir, 0o700);
  }
  return dirs;
}
