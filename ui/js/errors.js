import { t } from './i18n.js';

/**
 * Translate API/network failures into short, friendly, actionable human copy.
 * Never exposes stack traces, raw internal codes, or implementation details.
 * @param {any} err
 * @param {string} fallbackKey
 * @returns {string}
 */
export function friendlyError(err, fallbackKey = 'error.generic') {
  if (!err) return t(fallbackKey);
  if (err.name === 'AbortError' || err.code === 'REQUEST_CANCELLED') {
    return t('error.cancelled');
  }
  if (err.name === 'TypeError' && /fetch|network|load/i.test(String(err.message || ''))) {
    return t('error.offline');
  }

  const code = String(err.code || '').toUpperCase();
  const status = Number(err.status || err.statusCode || 0);

  if (code === 'STREAM_INTERRUPTED') return t('gameplay.streamInterrupted');
  if (code === 'VAULT_LOCKED' || status === 423) return t('error.vaultLocked');
  if (code === 'VAULT_UNLOCK_FAILED' || status === 401) return t('error.authFailed');
  if (code === 'RATE_LIMITED' || status === 429) return t('error.rateLimited');
  if (code === 'TIMEOUT' || code === 'PROVIDER_TIMEOUT' || status === 504) return t('error.timeout');
  if (
    code === 'PROVIDER_UNAVAILABLE' ||
    code === 'PROVIDER_NOT_CONFIGURED' ||
    code === 'PROVIDER_NETWORK_ERROR' ||
    status === 502 ||
    status === 503
  ) {
    return t('error.providerUnavailable');
  }
  if (code === 'MODEL_UNAVAILABLE') return t('error.modelUnavailable');
  if (code === 'INVALID_ENDPOINT' || code === 'ENDPOINT_BLOCKED') return t('error.invalidEndpoint');
  if (
    code === 'IMPORT_CONFLICT' ||
    code === 'DUPLICATE_PACK' ||
    code === 'REVISION_CONFLICT' ||
    code === 'SUMMARY_SNAPSHOT_STALE' ||
    code === 'SESSION_SEQUENCE_CONFLICT' ||
    status === 409
  ) {
    return t('error.conflict');
  }
  if (code === 'EXPORT_TOO_LARGE' || status === 413) return t('error.tooLarge');
  if (code === 'INVALID_EXPORT_PACKAGE' || code === 'IMPORTED_SESSION_INVALID' || code === 'CORRUPT_BACKUP') {
    return t('error.invalidPackage');
  }
  if (code === 'OUTPUT_SCHEMA_INVALID' || code === 'INVALID_PROVIDER_RESPONSE') {
    return t('error.unexpectedReply');
  }
  if (code === 'CONFIRMATION_REQUIRED') return t('error.confirmationRequired');
  if (status === 404) return t('error.notFound');

  // If the server message is already concise, single-line human prose without stack/code noise, keep it?
  // Safer policy: prefer curated localized fallback so no internal jargon leaks to non-technical users.
  return t(fallbackKey);
}

/**
 * Format byte sizes into friendly human-readable units (e.g. "24 KB", "1.4 MB").
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round((n / 1024) * 10) / 10} KB`;
  return `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`;
}

/**
 * Format an ISO timestamp into a clean localized short date/time string.
 * @param {string|null|undefined} iso
 * @param {string} [lang]
 * @returns {string}
 */
export function formatTimestamp(iso, lang = 'en') {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat(lang === 'id' ? 'id-ID' : 'en-US', {
      dateStyle: 'medium',
      timeStyle: 'short'
    }).format(d);
  } catch {
    return iso.slice(0, 10);
  }
}
