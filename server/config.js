import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '..');

const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * Parse simple KEY=VALUE lines from an optional .env file without overwriting
 * variables already set in process.env. Zero external dependencies.
 * @param {string} envPath
 */
function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) continue;
    if (Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

/**
 * Build and validate runtime configuration. Enforces loopback-only binding.
 * @param {Partial<{ host: string, port: number, dataDir: string, maxBodyBytes: number, env: string }>} [overrides]
 */
export function loadConfig(overrides = {}) {
  loadDotEnv(path.join(PROJECT_ROOT, '.env'));

  const host = String(overrides.host ?? process.env.HOST ?? '127.0.0.1').trim();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Refusing to bind to non-loopback host "${host}". Only 127.0.0.1, ::1, or localhost are permitted.`
    );
  }

  const rawPort = overrides.port ?? process.env.PORT ?? '4310';
  const port = Number.parseInt(String(rawPort), 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT value "${rawPort}". Expected integer 0-65535.`);
  }

  const rawDataDir = overrides.dataDir ?? process.env.DATA_DIR ?? './data';
  const dataDir = path.isAbsolute(rawDataDir)
    ? rawDataDir
    : path.resolve(PROJECT_ROOT, rawDataDir);

  const rawMaxBody = overrides.maxBodyBytes ?? process.env.MAX_BODY_BYTES ?? '2097152';
  const maxBodyBytes = Number.parseInt(String(rawMaxBody), 10);
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024 || maxBodyBytes > 25 * 1024 * 1024) {
    throw new Error(`Invalid MAX_BODY_BYTES value "${rawMaxBody}".`);
  }

  const rawMaxDoc = overrides.maxDocumentBytes ?? process.env.MAX_DOCUMENT_BYTES ?? String(2 * 1024 * 1024);
  const maxDocumentBytes = Number.parseInt(String(rawMaxDoc), 10);
  if (!Number.isInteger(maxDocumentBytes) || maxDocumentBytes < 1024 || maxDocumentBytes > 25 * 1024 * 1024) {
    throw new Error(`Invalid MAX_DOCUMENT_BYTES value "${rawMaxDoc}".`);
  }

  const rawMaxPackTotal = overrides.maxPackTotalBytes ?? process.env.MAX_PACK_TOTAL_BYTES ?? String(10 * 1024 * 1024);
  const maxPackTotalBytes = Number.parseInt(String(rawMaxPackTotal), 10);
  if (!Number.isInteger(maxPackTotalBytes) || maxPackTotalBytes < maxDocumentBytes) {
    throw new Error(`Invalid MAX_PACK_TOTAL_BYTES value "${rawMaxPackTotal}".`);
  }

  const rawGraceMs = overrides.retirementGraceMs ?? process.env.RETIREMENT_GRACE_MS ?? '300000';
  const retirementGraceMs = Number.parseInt(String(rawGraceMs), 10);
  if (!Number.isInteger(retirementGraceMs) || retirementGraceMs < 0) {
    throw new Error(`Invalid RETIREMENT_GRACE_MS value "${rawGraceMs}".`);
  }

  const nodeEnv = String(overrides.env ?? process.env.NODE_ENV ?? 'development');

  return {
    appName: 'Gargantuan - The Story Teller',
    version: '0.4.0',
    milestone: 'M4',
    host,
    port,
    dataDir,
    uiDir: path.join(PROJECT_ROOT, 'ui'),
    maxBodyBytes,
    maxDocumentBytes,
    maxPackTotalBytes,
    retirementGraceMs,
    nodeEnv
  };
}
