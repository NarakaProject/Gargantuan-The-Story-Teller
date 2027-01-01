import crypto from 'node:crypto';
import { maskKey } from '../security/redactor.js';

/**
 * Batch API-key import parser & masked preview builder (M4.1).
 *
 * Supported formats:
 *   Groq #1 | gsk_xxxxxxxxx
 *   Gemini #2 | AIzaxxxxxxxxx
 *   OpenAI | sk-xxxxxxxxx
 *   OpenRouter #1 | sk-or-xxxxxxxxx
 *   Anthropic #1 | sk-ant-xxxxxxxxx
 *   OpenAI-Compatible #1 | my-secret-key
 *
 * Never logs or returns full plaintext API keys in previews.
 */

const PROVIDER_ALIASES = new Map([
  ['groq', 'groq'],
  ['gemini', 'gemini'],
  ['google', 'gemini'],
  ['google gemini', 'gemini'],
  ['openai', 'openai'],
  ['openrouter', 'openrouter'],
  ['open router', 'openrouter'],
  ['anthropic', 'anthropic'],
  ['claude', 'anthropic'],
  ['openai-compatible', 'openai_compatible'],
  ['openai_compatible', 'openai_compatible'],
  ['openai compatible', 'openai_compatible'],
  ['custom', 'openai_compatible'],
  ['anthropic-compatible', 'anthropic_compatible'],
  ['anthropic_compatible', 'anthropic_compatible'],
  ['anthropic compatible', 'anthropic_compatible'],
  ['custom anthropic', 'anthropic_compatible'],
  ['ollama', 'ollama'],
  ['local-openai', 'local_openai_compatible'],
  ['local openai', 'local_openai_compatible'],
  ['local_openai_compatible', 'local_openai_compatible'],
  ['local openai-compatible', 'local_openai_compatible'],
  ['lmstudio', 'local_openai_compatible'],
  ['lm studio', 'local_openai_compatible'],
  ['llamacpp', 'local_openai_compatible'],
  ['llama.cpp', 'local_openai_compatible']
]);

export function resolveProviderAlias(rawLabel) {
  if (typeof rawLabel !== 'string') return null;
  const cleaned = rawLabel.trim();
  if (!cleaned) return null;
  // Strip optional trailing instance marker: "#1", "- 2", "2", etc.
  const base = cleaned
    .replace(/\s*#\s*\d+$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return PROVIDER_ALIASES.get(base) || null;
}

export function keyFingerprint(apiKey) {
  return crypto.createHash('sha256').update(apiKey.trim(), 'utf8').digest('hex');
}

/**
 * Parse raw batch text into categorized entries.
 * Returns `acceptedEntries` (internal use only during import — stripped in preview DTO!).
 *
 * @param {string} rawText
 * @param {Set<string>} [existingFingerprints]
 */
export function parseBatchCredentials(rawText, existingFingerprints = new Set()) {
  const valid = [];
  const invalid = [];
  const duplicateInBatch = [];
  const duplicateExisting = [];
  const unsupported = [];
  const seenBatchKeys = new Set();

  if (typeof rawText !== 'string') {
    return { valid, invalid, duplicateInBatch, duplicateExisting, unsupported, acceptedEntries: [] };
  }

  const lines = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const acceptedEntries = [];

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = lines[i];
    if (!rawLine || rawLine.trim().length === 0) continue;

    const pipeIdx = rawLine.indexOf('|');
    if (pipeIdx === -1) {
      invalid.push({ line: lineNo, reason: 'Missing "|" separator. Expected "Provider [#N] | api_key".' });
      continue;
    }

    const rawLabel = rawLine.slice(0, pipeIdx).trim();
    const rawKey = rawLine.slice(pipeIdx + 1).trim();

    if (!rawLabel) {
      invalid.push({ line: lineNo, reason: 'Missing provider label before "|".' });
      continue;
    }

    const providerId = resolveProviderAlias(rawLabel);
    if (!providerId) {
      unsupported.push({
        line: lineNo,
        label: rawLabel.slice(0, 80),
        keyMask: rawKey ? maskKey(rawKey) : '****',
        reason: `Unsupported provider "${rawLabel.slice(0, 40)}".`
      });
      continue;
    }

    if (rawKey.length < 8 || rawKey.length > 512 || /\s/.test(rawKey)) {
      invalid.push({
        line: lineNo,
        label: rawLabel.slice(0, 80),
        providerId,
        keyMask: rawKey ? maskKey(rawKey) : '****',
        reason: 'API key must be 8–512 non-whitespace characters.'
      });
      continue;
    }

    const fp = keyFingerprint(rawKey);
    const previewItem = {
      line: lineNo,
      providerId,
      label: rawLabel.slice(0, 80),
      keyMask: maskKey(rawKey)
    };

    if (seenBatchKeys.has(fp)) {
      duplicateInBatch.push({ ...previewItem, reason: 'Duplicate key within this batch.' });
      continue;
    }
    seenBatchKeys.add(fp);

    if (existingFingerprints.has(fp)) {
      duplicateExisting.push({ ...previewItem, reason: 'Key already exists in the vault.' });
      continue;
    }

    valid.push(previewItem);
    acceptedEntries.push({
      line: lineNo,
      providerId,
      label: previewItem.label,
      apiKey: rawKey
    });
  }

  return { valid, invalid, duplicateInBatch, duplicateExisting, unsupported, acceptedEntries };
}

/**
 * Strip all plaintext keys for safe HTTP preview response.
 */
export function sanitizeBatchPreview(parsed) {
  return {
    valid: parsed.valid,
    invalid: parsed.invalid,
    duplicateInBatch: parsed.duplicateInBatch,
    duplicateExisting: parsed.duplicateExisting,
    unsupported: parsed.unsupported,
    counts: {
      valid: parsed.valid.length,
      invalid: parsed.invalid.length,
      duplicateInBatch: parsed.duplicateInBatch.length,
      duplicateExisting: parsed.duplicateExisting.length,
      unsupported: parsed.unsupported.length
    }
  };
}
