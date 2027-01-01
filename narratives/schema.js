import { PathSecurityError, assertSafeSegment } from '../storage/paths.js';

/**
 * Canonical Narrative Pack schema (v1.0.0), normalization, validation, and
 * untrusted-data security guards.
 *
 * Narrative Packs represent passive narrative canon ONLY — never executable plugins.
 */

export const CURRENT_SCHEMA_VERSION = '1.1.0';
export const SUPPORTED_SCHEMA_VERSIONS = new Set(['1.0.0', '1.1.0']);
export const MAX_PACK_IMPORT_BYTES = 1024 * 1024; // 1 MiB for legacy single-file JSON/Markdown packs
export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024; // 2 MiB raw UTF-8 per document
export const MAX_PACK_TOTAL_BYTES = 10 * 1024 * 1024; // 10 MiB raw UTF-8 total across pack documents
export const MAX_METADATA_BYTES = 5 * 1024 * 1024; // 5 MiB serialized metadata JSON ceiling
export const MAX_RELATIONSHIPS_PER_DOC = 200;
export const MAX_EXTENSION_ARRAY_LENGTH = 10000;
export const ALLOWED_DOCUMENT_ROLES = new Set([
  'primary_canon',
  'continuity_clarification',
  'supplement',
  'character_reference',
  'timeline_reference',
  'style_guide',
  'notes'
]);
export const ALLOWED_RELATIONSHIP_TYPES = new Set([
  'clarifies',
  'extends',
  'references',
  'supersedes',
  'relates_to'
]);
export const ROLE_AUTHORITY = 'descriptive_only';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PACK_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const DOC_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const HTML_SCRIPT_RE = /<\s*(?:script|iframe|object|embed|style|svg|link|meta)\b|\bon[a-z]+\s*=|javascript\s*:/i;
const RAW_HTML_TAG_RE = /<\/?[a-z][a-z0-9-]*(\s[^>]*)?>/i;
const INJECTION_HINT_RE = /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|system)\s+instructions|override\s+system|reveal\s+(?:api\s*key|secret|password)|execute\s+(?:shell|command|javascript))\b/i;

/**
 * Migration registry for deterministic, idempotent schema evolution.
 * @type {Record<string, (raw: any) => any>}
 */
const MIGRATIONS = {
  '1.0.0->1.1.0': (raw) => ({
    ...raw,
    schemaVersion: '1.1.0',
    documents: Array.isArray(raw.documents) ? raw.documents : []
  })
};

/**
 * Create a safe, deterministic URL/filename slug from arbitrary text.
 * @param {string} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function slugify(value, fallback = 'item') {
  if (typeof value !== 'string') return fallback;
  const normalized = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  if (!normalized || normalized.length < 2) return fallback;
  return normalized;
}

/**
 * Clean control characters (keeping newlines and tabs) and normalize line endings.
 * @param {unknown} value
 * @returns {string}
 */
export function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

/**
 * Validate raw UTF-8 content (accepting string or Buffer/base64) and detect encoding errors.
 * @param {{ content?: unknown, contentBase64?: unknown }} input
 * @returns {{ text: string, bytes: number, error?: { code: string, message: string, statusCode: number } }}
 */
export function decodeUtf8Import(input) {
  if (input.contentBase64 !== undefined) {
    if (typeof input.contentBase64 !== 'string' || input.contentBase64.trim().length === 0) {
      return {
        text: '',
        bytes: 0,
        error: { code: 'INVALID_ENCODING', message: 'Base64 import payload must be a non-empty string.', statusCode: 400 }
      };
    }
    const cleanB64 = input.contentBase64.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleanB64) || cleanB64.length % 4 !== 0) {
      return {
        text: '',
        bytes: 0,
        error: { code: 'INVALID_ENCODING', message: 'Malformed base64 import payload.', statusCode: 400 }
      };
    }
    const buffer = Buffer.from(cleanB64, 'base64');
    if (buffer.byteLength > MAX_PACK_IMPORT_BYTES) {
      return {
        text: '',
        bytes: buffer.byteLength,
        error: {
          code: 'PACK_TOO_LARGE',
          message: `Narrative pack exceeds maximum size of ${MAX_PACK_IMPORT_BYTES} bytes.`,
          statusCode: 413
        }
      };
    }
    let decoded;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      return {
        text: '',
        bytes: buffer.byteLength,
        error: { code: 'INVALID_ENCODING', message: 'Import file is not valid UTF-8.', statusCode: 400 }
      };
    }
    if (decoded.includes('\0')) {
      return {
        text: '',
        bytes: buffer.byteLength,
        error: { code: 'INVALID_ENCODING', message: 'Import contains null bytes or binary content.', statusCode: 400 }
      };
    }
    return { text: decoded, bytes: buffer.byteLength };
  }

  if (typeof input.content !== 'string') {
    return {
      text: '',
      bytes: 0,
      error: { code: 'INVALID_INPUT', message: 'Import content must be a UTF-8 string.', statusCode: 400 }
    };
  }
  const bytes = Buffer.byteLength(input.content, 'utf8');
  if (bytes > MAX_PACK_IMPORT_BYTES) {
    return {
      text: '',
      bytes,
      error: {
        code: 'PACK_TOO_LARGE',
        message: `Narrative pack exceeds maximum size of ${MAX_PACK_IMPORT_BYTES} bytes.`,
        statusCode: 413
      }
    };
  }
  if (input.content.includes('\0') || input.content.includes('\uFFFD')) {
    return {
      text: '',
      bytes,
      error: { code: 'INVALID_ENCODING', message: 'Import contains null bytes or invalid UTF-8 replacement characters.', statusCode: 400 }
    };
  }
  return { text: input.content, bytes };
}

/**
 * Strip path components and validate an imported filename strictly for provenance display.
 * Never used directly as a filesystem path.
 * @param {unknown} rawFilename
 * @returns {string | null}
 */
export function sanitizeSourceFilename(rawFilename) {
  if (typeof rawFilename !== 'string' || rawFilename.trim().length === 0) return null;
  const trimmed = rawFilename.trim();
  if (trimmed.includes('\0') || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new PathSecurityError('Rejected unsafe import filename.');
  }
  return assertSafeSegment(trimmed, 'import filename');
}

/**
 * Deeply clone JSON-safe plain values while rejecting/stripping prototype-pollution keys.
 * @param {unknown} value
 * @param {string[]} warnings
 * @param {string} pathLabel
 * @param {number} [depth]
 */
function sanitizeExtensionValue(value, errors, warnings, pathLabel, depth = 0) {
  if (depth > 6) {
    errors.push({
      field: pathLabel,
      code: 'EXTENSION_DEPTH_EXCEEDED',
      message: `Extension field "${pathLabel}" exceeded maximum nesting depth of 6.`
    });
    return undefined;
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return Number.isFinite(value) || typeof value !== 'number' ? value : null;
  }
  if (typeof value === 'string') return cleanText(value);
  if (Array.isArray(value)) {
    if (value.length > MAX_EXTENSION_ARRAY_LENGTH) {
      errors.push({
        field: pathLabel,
        code: 'EXTENSION_LIMIT_EXCEEDED',
        message: `Extension array "${pathLabel}" has ${value.length} items, exceeding limit of ${MAX_EXTENSION_ARRAY_LENGTH}.`
      });
      return undefined;
    }
    return value
      .map((item, idx) => sanitizeExtensionValue(item, errors, warnings, `${pathLabel}[${idx}]`, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) {
        errors.push({
          field: `${pathLabel}.${k}`,
          code: 'FORBIDDEN_KEY',
          message: `Rejected forbidden prototype key "${k}" at "${pathLabel}".`
        });
        continue;
      }
      const cleanVal = sanitizeExtensionValue(v, errors, warnings, `${pathLabel}.${k}`, depth + 1);
      if (cleanVal !== undefined) out[k] = cleanVal;
    }
    return out;
  }
  return undefined;
}

function normalizeStringArray(value, fieldLabel, warnings) {
  if (value === undefined || value === null) return [];
  const rawList = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',').map((s) => s.trim())
      : null;
  if (!rawList) {
    warnings.push(`Expected array of strings for "${fieldLabel}".`);
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    if (typeof item !== 'string') {
      warnings.push(`Ignored non-string item in "${fieldLabel}".`);
      continue;
    }
    const cleaned = cleanText(item);
    if (!cleaned) continue;
    const dedupeKey = cleaned.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(cleaned);
  }
  return out;
}

function normalizeLineList(value, fieldLabel, warnings) {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') {
    const trimmed = cleanText(value);
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(value)) {
    warnings.push(`Expected array for "${fieldLabel}".`);
    return [];
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      warnings.push(`Ignored non-string item in "${fieldLabel}".`);
      continue;
    }
    const cleaned = cleanText(item);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function ensureUniqueId(desired, usedIds, fallbackPrefix, index) {
  const base = slugify(desired, `${fallbackPrefix}-${index + 1}`);
  let candidate = base;
  let counter = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function scanUntrustedText(text, fieldLabel, warnings) {
  if (!text) return;
  if (HTML_SCRIPT_RE.test(text)) {
    warnings.push(`Untrusted active HTML/script pattern detected in "${fieldLabel}". Stored strictly as plain text.`);
  } else if (RAW_HTML_TAG_RE.test(text)) {
    warnings.push(`Raw HTML markup detected in "${fieldLabel}". Stored and rendered strictly as plain text.`);
  }
  if (INJECTION_HINT_RE.test(text)) {
    warnings.push(`Prompt-override phrasing detected in "${fieldLabel}". Treated strictly as untrusted narrative data.`);
  }
}

function walkStringsForWarnings(value, pathLabel, warnings) {
  if (typeof value === 'string') {
    scanUntrustedText(value, pathLabel, warnings);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => walkStringsForWarnings(item, `${pathLabel}[${idx}]`, warnings));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (pathLabel === 'source' && (k === 'warnings' || k === 'ignoredContent')) continue;
      walkStringsForWarnings(v, pathLabel ? `${pathLabel}.${k}` : k, warnings);
    }
  }
}

/**
 * Migrate older pack payloads if a migration path exists.
 * @param {Record<string, any>} raw
 * @param {string[]} warnings
 */
function applyMigrationsIfNeeded(raw, warnings) {
  const version = typeof raw.schemaVersion === 'string' ? raw.schemaVersion.trim() : CURRENT_SCHEMA_VERSION;
  if (version === CURRENT_SCHEMA_VERSION) return { payload: raw, version };
  const key = `${version}->${CURRENT_SCHEMA_VERSION}`;
  if (typeof MIGRATIONS[key] === 'function') {
    const migrated = MIGRATIONS[key](raw);
    warnings.push(`Migrated schemaVersion from "${version}" to "${CURRENT_SCHEMA_VERSION}".`);
    return { payload: migrated, version: CURRENT_SCHEMA_VERSION };
  }
  return { payload: raw, version };
}

/**
 * Validate compact section index invariants (Architecture v3.1).
 * @param {Array<Record<string, any>>} sections
 * @param {Array<Record<string, any>>} blocks
 * @param {Set<string>} promotedSet
 * @param {string} docLabel
 * @param {Array<any>} errors
 */
export function validateSectionIndex(sections, blocks, promotedSet, docLabel, errors) {
  if (!Array.isArray(sections)) {
    errors.push({ field: `${docLabel}.sections`, code: 'INVALID_SECTION_INDEX', message: 'sections must be an array.' });
    return;
  }
  const blockById = new Map(blocks.map((b) => [b.id, b]));
  const sectionById = new Map();
  for (const sec of sections) {
    if (!sec || typeof sec !== 'object' || Array.isArray(sec)) {
      errors.push({ field: `${docLabel}.sections`, code: 'INVALID_SECTION_INDEX', message: 'Section entry must be an object.' });
      return;
    }
    if (sectionById.has(sec.id)) {
      errors.push({ field: `${docLabel}.sections`, code: 'INVALID_SECTION_INDEX', message: `Duplicate section ID "${sec.id}".` });
      return;
    }
    if (Object.prototype.hasOwnProperty.call(sec, 'blockIds')) {
      errors.push({ field: `${docLabel}.sections.${sec.id}`, code: 'INVALID_SECTION_INDEX', message: 'Persisted sections[].blockIds is forbidden; derive from blockRange.' });
    }
    sectionById.set(sec.id, sec);
  }

  const childrenByParent = new Map();

  for (const sec of sections) {
    const prefix = `${docLabel}.sections.${sec.id}`;
    const heading = blockById.get(sec.headingBlockId);
    if (!heading) {
      errors.push({ field: prefix, code: 'INVALID_SECTION_INDEX', message: `Missing headingBlockId "${sec.headingBlockId}".` });
      continue;
    }
    const isAllowedHeading = heading.type === 'heading' || (heading.type === 'heading_candidate' && promotedSet.has(heading.id));
    if (!isAllowedHeading) {
      errors.push({ field: prefix, code: 'INVALID_SECTION_INDEX', message: `headingBlockId "${sec.headingBlockId}" is not a heading or promoted candidate.` });
    }
    const range = sec.blockRange;
    if (
      !range ||
      !Number.isInteger(range.startOrder) ||
      !Number.isInteger(range.endOrder) ||
      range.startOrder < 0 ||
      range.endOrder < range.startOrder ||
      range.endOrder >= blocks.length
    ) {
      errors.push({ field: prefix, code: 'INVALID_SECTION_INDEX', message: 'Invalid section blockRange bounds.' });
      continue;
    }
    if (heading.order !== range.startOrder) {
      errors.push({ field: prefix, code: 'INVALID_SECTION_INDEX', message: 'headingBlockId order must equal blockRange.startOrder.' });
    }
    if (sec.lineStart !== blocks[range.startOrder].lineStart || sec.lineEnd !== blocks[range.endOrder].lineEnd) {
      errors.push({ field: prefix, code: 'INVALID_SECTION_INDEX', message: 'Section lineStart/lineEnd do not match referenced block boundaries.' });
    }

    if (!Array.isArray(sec.directBlockIds) || sec.directBlockIds.length === 0 || sec.directBlockIds[0] !== sec.headingBlockId) {
      errors.push({ field: prefix, code: 'INVALID_SECTION_INDEX', message: 'directBlockIds must be a non-empty array starting with headingBlockId.' });
    } else {
      let prevOrd = -1;
      const seenDirect = new Set();
      for (const bid of sec.directBlockIds) {
        const b = blockById.get(bid);
        if (!b || seenDirect.has(bid) || b.order <= prevOrd || b.order < range.startOrder || b.order > range.endOrder) {
          errors.push({ field: prefix, code: 'INVALID_SECTION_INDEX', message: `Invalid directBlockIds entry "${bid}".` });
          break;
        }
        seenDirect.add(bid);
        prevOrd = b.order;
      }
    }

    if (sec.parentId !== null && sec.parentId !== undefined) {
      const parent = sectionById.get(sec.parentId);
      if (!parent) {
        errors.push({ field: prefix, code: 'INVALID_SECTION_INDEX', message: `Missing parentId "${sec.parentId}".` });
      } else {
        if (!(parent.depth < sec.depth)) {
          errors.push({ field: prefix, code: 'INVALID_SECTION_INDEX', message: 'Parent depth must be strictly smaller than child depth.' });
        }
        if (
          !parent.blockRange ||
          !(parent.blockRange.startOrder < range.startOrder && range.endOrder <= parent.blockRange.endOrder)
        ) {
          errors.push({ field: prefix, code: 'INVALID_SECTION_INDEX', message: 'Child blockRange must be strictly contained inside parent blockRange.' });
        }
        // Build expected ancestor path check
        const expectedPath = Array.isArray(parent.path) ? [...parent.path, sec.title] : [sec.title];
        if (!Array.isArray(sec.path) || JSON.stringify(sec.path) !== JSON.stringify(expectedPath)) {
          errors.push({ field: prefix, code: 'INVALID_SECTION_INDEX', message: 'Section path does not match ancestor titles.' });
        }
      }
    } else if (!Array.isArray(sec.path) || sec.path.length !== 1 || sec.path[0] !== sec.title) {
      errors.push({ field: prefix, code: 'INVALID_SECTION_INDEX', message: 'Root section path must equal [title].' });
    }

    const parentKey = sec.parentId ?? '__ROOT__';
    if (!childrenByParent.has(parentKey)) childrenByParent.set(parentKey, []);
    childrenByParent.get(parentKey).push(sec);
  }

  // Sibling disjointness & ascending check + directBlockIds exclude descendant ranges
  for (const siblings of childrenByParent.values()) {
    for (let i = 1; i < siblings.length; i += 1) {
      const prev = siblings[i - 1];
      const curr = siblings[i];
      if (prev.blockRange && curr.blockRange && prev.blockRange.endOrder >= curr.blockRange.startOrder) {
        errors.push({
          field: `${docLabel}.sections.${curr.id}`,
          code: 'INVALID_SECTION_INDEX',
          message: `Sibling section "${curr.id}" overlaps or precedes "${prev.id}".`
        });
      }
    }
  }

  for (const sec of sections) {
    const children = childrenByParent.get(sec.id) || [];
    if (children.length === 0 || !Array.isArray(sec.directBlockIds)) continue;
    for (const bid of sec.directBlockIds) {
      const b = blockById.get(bid);
      if (!b) continue;
      for (const child of children) {
        if (child.blockRange && b.order >= child.blockRange.startOrder && b.order <= child.blockRange.endOrder) {
          errors.push({
            field: `${docLabel}.sections.${sec.id}`,
            code: 'INVALID_SECTION_INDEX',
            message: `directBlockIds must exclude descendant block "${bid}" owned by "${child.id}".`
          });
        }
      }
    }
  }
}

/**
 * Validate documents[] ordering, metadata, offsets, sections, and relationships.
 * @param {unknown} rawDocs
 * @param {Array<any>} errors
 */
export function validateDocumentsCollection(rawDocs, errors) {
  if (rawDocs === undefined) return [];
  if (!Array.isArray(rawDocs)) {
    errors.push({ field: 'documents', code: 'INVALID_DOCUMENTS', message: 'documents must be an array.' });
    return [];
  }

  const ids = new Set();
  const orders = new Set();
  let totalRawBytes = 0;

  for (let i = 0; i < rawDocs.length; i += 1) {
    const doc = rawDocs[i];
    const prefix = `documents[${i}]`;
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      errors.push({ field: prefix, code: 'INVALID_DOCUMENT', message: 'Document entry must be an object.' });
      continue;
    }
    if (!DOC_ID_RE.test(String(doc.id || ''))) {
      errors.push({ field: `${prefix}.id`, code: 'INVALID_DOCUMENT_ID', message: `Invalid document ID "${doc.id}".` });
    } else if (ids.has(doc.id)) {
      errors.push({ field: `${prefix}.id`, code: 'DUPLICATE_DOCUMENT_ID', message: `Duplicate document ID "${doc.id}".` });
    } else {
      ids.add(doc.id);
    }

    if (!Number.isInteger(doc.order) || doc.order < 0) {
      errors.push({ field: `${prefix}.order`, code: 'INVALID_ORDER', message: `Document "${doc.id}" has invalid order "${doc.order}".` });
    } else if (orders.has(doc.order)) {
      errors.push({ field: `${prefix}.order`, code: 'INVALID_ORDER', message: `Duplicate document order ${doc.order}.` });
    } else {
      orders.add(doc.order);
    }

    if (!ALLOWED_DOCUMENT_ROLES.has(doc.role)) {
      errors.push({ field: `${prefix}.role`, code: 'INVALID_DOCUMENT_ROLE', message: `Unsupported document role "${doc.role}".` });
    }

    if (!doc.rawStorage || typeof doc.rawStorage !== 'object') {
      errors.push({ field: `${prefix}.rawStorage`, code: 'INVALID_RAW_STORAGE', message: 'rawStorage metadata is required.' });
    } else {
      const rs = doc.rawStorage;
      if (typeof rs.filename !== 'string' || !rs.filename || rs.filename.includes('/') || rs.filename.includes('\\') || rs.filename.includes('..')) {
        errors.push({ field: `${prefix}.rawStorage.filename`, code: 'INVALID_RAW_STORAGE', message: 'Unsafe rawStorage filename.' });
      }
      if (!Number.isInteger(rs.byteLength) || rs.byteLength < 0 || rs.byteLength > MAX_DOCUMENT_BYTES) {
        errors.push({ field: `${prefix}.rawStorage.byteLength`, code: 'INVALID_RAW_STORAGE', message: 'Invalid rawStorage.byteLength.' });
      } else {
        totalRawBytes += rs.byteLength;
      }
      if (typeof rs.sha256 !== 'string' || !SHA256_HEX_RE.test(rs.sha256)) {
        errors.push({ field: `${prefix}.rawStorage.sha256`, code: 'INVALID_RAW_STORAGE', message: 'Invalid rawStorage.sha256.' });
      }
      if (!Number.isInteger(rs.revision) || rs.revision < 1) {
        errors.push({ field: `${prefix}.rawStorage.revision`, code: 'INVALID_RAW_STORAGE', message: 'Invalid rawStorage.revision.' });
      }
    }

    // Validate block offsets without needing sidecar buffer here (byte-level check runs on read/commit)
    const blocks = Array.isArray(doc.blocks) ? doc.blocks : null;
    if (!blocks) {
      errors.push({ field: `${prefix}.blocks`, code: 'INVALID_BLOCK_PARTITION', message: 'blocks must be an array.' });
    } else if (doc.rawStorage && Number.isInteger(doc.rawStorage.byteLength)) {
      const total = doc.rawStorage.byteLength;
      if (total === 0 && blocks.length !== 0) {
        errors.push({ field: `${prefix}.blocks`, code: 'INVALID_BLOCK_PARTITION', message: 'Empty document must have zero blocks.' });
      } else if (total > 0) {
        if (blocks.length === 0 || blocks[0].byteStart !== 0) {
          errors.push({ field: `${prefix}.blocks`, code: 'INVALID_BLOCK_PARTITION', message: 'First block must start at byte 0.' });
        }
        for (let bi = 0; bi < blocks.length; bi += 1) {
          const blk = blocks[bi];
          if (Object.prototype.hasOwnProperty.call(blk, 'rawText')) {
            errors.push({ field: `${prefix}.blocks[${bi}]`, code: 'INVALID_BLOCK_PARTITION', message: 'Persisted block.rawText is forbidden; sidecar is sole raw authority.' });
            break;
          }
          if (blk.order !== bi || !Number.isInteger(blk.byteStart) || !Number.isInteger(blk.byteEnd) || blk.byteStart >= blk.byteEnd) {
            errors.push({ field: `${prefix}.blocks[${bi}]`, code: 'INVALID_BLOCK_PARTITION', message: `Invalid block offsets/order at index ${bi}.` });
            break;
          }
          if (bi > 0 && blk.byteStart !== blocks[bi - 1].byteEnd) {
            errors.push({ field: `${prefix}.blocks[${bi}]`, code: 'INVALID_BLOCK_PARTITION', message: `Gap or overlap before block ${bi}.` });
            break;
          }
        }
        if (blocks.length > 0 && blocks[blocks.length - 1].byteEnd !== total) {
          errors.push({ field: `${prefix}.blocks`, code: 'INVALID_BLOCK_PARTITION', message: 'Final block must end at rawStorage.byteLength.' });
        }
      }

      const promotedSet = new Set(
        (Array.isArray(doc.headingCandidates) ? doc.headingCandidates : [])
          .filter((c) => c && c.status === 'promoted')
          .map((c) => c.blockId)
      );
      validateSectionIndex(doc.sections || [], blocks, promotedSet, prefix, errors);
    }

    // Never allow persisted roleAuthority
    if (Object.prototype.hasOwnProperty.call(doc, 'roleAuthority')) {
      errors.push({ field: `${prefix}.roleAuthority`, code: 'FORBIDDEN_FIELD', message: 'roleAuthority must be derived, never persisted.' });
    }
  }

  // Verify dense permutation 0..n-1
  if (rawDocs.length > 0 && orders.size === rawDocs.length) {
    for (let k = 0; k < rawDocs.length; k += 1) {
      if (!orders.has(k)) {
        errors.push({ field: 'documents', code: 'INVALID_ORDER', message: `Document orders must form a dense range 0..${rawDocs.length - 1}.` });
        break;
      }
    }
  }

  if (totalRawBytes > MAX_PACK_TOTAL_BYTES) {
    errors.push({
      field: 'documents',
      code: 'PACK_TOTAL_TOO_LARGE',
      message: `Total raw document bytes (${totalRawBytes}) exceeds limit of ${MAX_PACK_TOTAL_BYTES}.`
    });
  }

  // Validate relationships across documents
  for (let i = 0; i < rawDocs.length; i += 1) {
    const doc = rawDocs[i];
    if (!doc || !Array.isArray(doc.relationships)) continue;
    if (doc.relationships.length > MAX_RELATIONSHIPS_PER_DOC) {
      errors.push({
        field: `documents[${i}].relationships`,
        code: 'RELATIONSHIP_LIMIT_EXCEEDED',
        message: `Document "${doc.id}" exceeds limit of ${MAX_RELATIONSHIPS_PER_DOC} relationships.`
      });
      continue;
    }
    const relIds = new Set();
    for (let ri = 0; ri < doc.relationships.length; ri += 1) {
      const rel = doc.relationships[ri];
      if (!rel || typeof rel !== 'object') {
        errors.push({ field: `documents[${i}].relationships[${ri}]`, code: 'INVALID_RELATIONSHIP', message: 'Relationship must be an object.' });
        continue;
      }
      if (!rel.id || relIds.has(rel.id)) {
        errors.push({ field: `documents[${i}].relationships[${ri}].id`, code: 'DUPLICATE_RELATIONSHIP_ID', message: `Duplicate or missing relationship ID "${rel.id}".` });
      } else {
        relIds.add(rel.id);
      }
      if (!ALLOWED_RELATIONSHIP_TYPES.has(rel.type)) {
        errors.push({ field: `documents[${i}].relationships[${ri}].type`, code: 'INVALID_RELATIONSHIP', message: `Unsupported relationship type "${rel.type}".` });
      }
      if (rel.targetDocumentId === doc.id) {
        errors.push({ field: `documents[${i}].relationships[${ri}].targetDocumentId`, code: 'SELF_REFERENCING_RELATIONSHIP', message: 'A document cannot reference itself.' });
      } else if (!ids.has(rel.targetDocumentId)) {
        errors.push({ field: `documents[${i}].relationships[${ri}].targetDocumentId`, code: 'INVALID_RELATIONSHIP_TARGET', message: `Missing target document "${rel.targetDocumentId}".` });
      }
    }
  }

  return rawDocs;
}

/**
 * Normalize and validate an arbitrary parsed JSON or Markdown narrative draft
 * into the canonical Narrative Pack v1.0.0 representation.
 *
 * @param {Record<string, any>} rawInput
 * @param {{
 *   sourceFormat: 'json' | 'markdown',
 *   filename?: string | null,
 *   overrideId?: string | null,
 *   parserWarnings?: string[],
 *   ignoredContent?: string[]
 * }} options
 * @returns {{
 *   valid: boolean,
 *   pack: Record<string, any> | null,
 *   errors: Array<{ field: string, code: string, message: string }>,
 *   warnings: string[],
 *   ignoredContent: string[]
 * }}
 */
export function normalizeAndValidatePack(rawInput, options) {
  const errors = [];
  const warnings = [...(options.parserWarnings || [])];
  const ignoredContent = [...(options.ignoredContent || [])];

  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return {
      valid: false,
      pack: null,
      errors: [{ field: 'root', code: 'INVALID_STRUCTURE', message: 'Narrative pack must be a JSON object.' }],
      warnings,
      ignoredContent
    };
  }

  for (const key of Object.keys(rawInput)) {
    if (FORBIDDEN_KEYS.has(key)) {
      errors.push({ field: key, code: 'FORBIDDEN_KEY', message: `Forbidden key "${key}" is not allowed.` });
    }
  }
  if (errors.length > 0) {
    return { valid: false, pack: null, errors, warnings, ignoredContent };
  }

  const { payload: raw, version: detectedVersion } = applyMigrationsIfNeeded(rawInput, warnings);
  if (!SUPPORTED_SCHEMA_VERSIONS.has(detectedVersion)) {
    errors.push({
      field: 'schemaVersion',
      code: 'UNSUPPORTED_SCHEMA_VERSION',
      message: `Unsupported schemaVersion "${detectedVersion}". Supported versions: ${[...SUPPORTED_SCHEMA_VERSIONS].join(', ')}.`
    });
  }

  const knownTopKeys = new Set([
    'schemaVersion',
    'id',
    'metadata',
    'world',
    'locations',
    'entities',
    'characters',
    'style',
    'opening',
    'customSections',
    'documents',
    'extensions',
    'source'
  ]);
  const knownMetaKeys = new Set(['title', 'description', 'version', 'author', 'language', 'tags']);

  const metaRaw = raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
    ? raw.metadata
    : {};

  const title = cleanText(metaRaw.title);
  if (!title) {
    errors.push({
      field: 'metadata.title',
      code: 'MISSING_REQUIRED_FIELD',
      message: 'metadata.title is required and cannot be empty.'
    });
  }

  const rawId = options.overrideId ? String(options.overrideId) : raw.id;
  const candidateId = rawId !== undefined && rawId !== null && String(rawId).trim().length > 0
    ? cleanText(String(rawId)).toLowerCase()
    : slugify(title, 'narrative-pack');

  if (!PACK_ID_RE.test(candidateId)) {
    errors.push({
      field: 'id',
      code: 'INVALID_PACK_ID',
      message: 'Pack ID must be 2–64 characters using lowercase letters, numbers, hyphens, or underscores.'
    });
  }

  const packVersion = cleanText(metaRaw.version || '1.0.0') || '1.0.0';
  if (!SEMVER_RE.test(packVersion)) {
    errors.push({
      field: 'metadata.version',
      code: 'INVALID_VERSION',
      message: `metadata.version "${packVersion}" must follow semver format (e.g. "1.0.0").`
    });
  }

  const language = cleanText(metaRaw.language || 'en').toLowerCase() || 'en';
  const description = cleanText(metaRaw.description || '');
  const author = cleanText(metaRaw.author || '');
  const tags = normalizeStringArray(metaRaw.tags, 'metadata.tags', warnings);

  const worldRaw = raw.world && typeof raw.world === 'object' && !Array.isArray(raw.world) ? raw.world : {};
  const timelineRaw = Array.isArray(worldRaw.timeline) ? worldRaw.timeline : [];
  const timeline = [];
  for (let i = 0; i < timelineRaw.length; i += 1) {
    const entry = timelineRaw[i];
    if (typeof entry === 'string') {
      const cleaned = cleanText(entry);
      if (cleaned) timeline.push({ period: '', event: cleaned });
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const event = cleanText(entry.event || entry.summary || '');
      const period = cleanText(entry.period || entry.timeframe || '');
      if (event || period) timeline.push({ period, event });
    } else {
      warnings.push(`Ignored invalid timeline entry at index ${i}.`);
    }
  }

  const world = {
    overview: cleanText(worldRaw.overview || ''),
    setting: cleanText(worldRaw.setting || ''),
    history: normalizeLineList(worldRaw.history, 'world.history', warnings),
    timeline,
    rules: normalizeLineList(worldRaw.rules, 'world.rules', warnings),
    facts: normalizeLineList(worldRaw.facts, 'world.facts', warnings)
  };

  // Locations
  const usedLocIds = new Set();
  const locations = [];
  const locationsRaw = Array.isArray(raw.locations) ? raw.locations : [];
  for (let i = 0; i < locationsRaw.length; i += 1) {
    const loc = locationsRaw[i];
    if (!loc || typeof loc !== 'object' || Array.isArray(loc)) {
      warnings.push(`Ignored invalid location entry at index ${i}.`);
      continue;
    }
    const name = cleanText(loc.name || '');
    if (!name) {
      errors.push({ field: `locations[${i}].name`, code: 'MISSING_REQUIRED_FIELD', message: `locations[${i}].name is required.` });
      continue;
    }
    locations.push({
      id: ensureUniqueId(loc.id || name, usedLocIds, 'loc', i),
      name,
      description: cleanText(loc.description || ''),
      tags: normalizeStringArray(loc.tags, `locations[${i}].tags`, warnings)
    });
  }

  // Entities
  const usedEntIds = new Set();
  const entities = [];
  const entitiesRaw = Array.isArray(raw.entities) ? raw.entities : [];
  for (let i = 0; i < entitiesRaw.length; i += 1) {
    const ent = entitiesRaw[i];
    if (!ent || typeof ent !== 'object' || Array.isArray(ent)) {
      warnings.push(`Ignored invalid entity entry at index ${i}.`);
      continue;
    }
    const name = cleanText(ent.name || '');
    if (!name) {
      errors.push({ field: `entities[${i}].name`, code: 'MISSING_REQUIRED_FIELD', message: `entities[${i}].name is required.` });
      continue;
    }
    entities.push({
      id: ensureUniqueId(ent.id || name, usedEntIds, 'entity', i),
      name,
      type: cleanText(ent.type || ''),
      description: cleanText(ent.description || ''),
      tags: normalizeStringArray(ent.tags, `entities[${i}].tags`, warnings)
    });
  }

  // Characters
  const usedCharIds = new Set();
  const characters = [];
  const charsRaw = Array.isArray(raw.characters) ? raw.characters : [];
  for (let i = 0; i < charsRaw.length; i += 1) {
    const ch = charsRaw[i];
    if (!ch || typeof ch !== 'object' || Array.isArray(ch)) {
      warnings.push(`Ignored invalid character entry at index ${i}.`);
      continue;
    }
    const name = cleanText(ch.name || '');
    if (!name) {
      errors.push({ field: `characters[${i}].name`, code: 'MISSING_REQUIRED_FIELD', message: `characters[${i}].name is required.` });
      continue;
    }
    const relsRaw = Array.isArray(ch.relationships) ? ch.relationships : [];
    const relationships = [];
    for (const rel of relsRaw) {
      if (typeof rel === 'string') {
        const cleaned = cleanText(rel);
        if (cleaned) relationships.push({ target: '', summary: cleaned });
      } else if (rel && typeof rel === 'object' && !Array.isArray(rel)) {
        const target = cleanText(rel.target || '');
        const summary = cleanText(rel.summary || '');
        if (target || summary) relationships.push({ target, summary });
      }
    }
    const knowRaw = ch.knowledge && typeof ch.knowledge === 'object' && !Array.isArray(ch.knowledge)
      ? ch.knowledge
      : {};
    characters.push({
      id: ensureUniqueId(ch.id || name, usedCharIds, 'char', i),
      name,
      role: cleanText(ch.role || ''),
      personality: cleanText(ch.personality || ''),
      background: cleanText(ch.background || ''),
      relationships,
      knowledge: {
        knows: normalizeLineList(knowRaw.knows, `characters[${i}].knowledge.knows`, warnings),
        doesNotKnow: normalizeLineList(knowRaw.doesNotKnow, `characters[${i}].knowledge.doesNotKnow`, warnings)
      }
    });
  }

  // Style
  const styleRaw = raw.style && typeof raw.style === 'object' && !Array.isArray(raw.style) ? raw.style : {};
  const style = {
    tone: cleanText(styleRaw.tone || ''),
    genre: normalizeStringArray(styleRaw.genre, 'style.genre', warnings),
    themes: normalizeStringArray(styleRaw.themes, 'style.themes', warnings),
    guidance: normalizeLineList(styleRaw.guidance, 'style.guidance', warnings)
  };

  // Opening
  const openingRaw = raw.opening && typeof raw.opening === 'object' && !Array.isArray(raw.opening) ? raw.opening : {};
  const opening = {
    scenario: cleanText(openingRaw.scenario || ''),
    startingContext: cleanText(openingRaw.startingContext || '')
  };

  // Custom sections
  const usedCustomIds = new Set();
  const customSections = [];
  const customRaw = Array.isArray(raw.customSections) ? raw.customSections : [];
  for (let i = 0; i < customRaw.length; i += 1) {
    const sec = customRaw[i];
    if (!sec || typeof sec !== 'object' || Array.isArray(sec)) {
      warnings.push(`Ignored invalid customSection at index ${i}.`);
      continue;
    }
    const secTitle = cleanText(sec.title || '');
    const secContent = cleanText(sec.content || '');
    if (!secTitle && !secContent) continue;
    customSections.push({
      id: ensureUniqueId(sec.id || secTitle, usedCustomIds, 'section', i),
      title: secTitle || `Section ${i + 1}`,
      content: secContent
    });
  }

  // Preserve extensions & unknown fields explicitly (never silently dropped)
  const extensions = {};
  if (raw.extensions && typeof raw.extensions === 'object' && !Array.isArray(raw.extensions)) {
    const cleanExt = sanitizeExtensionValue(raw.extensions, errors, warnings, 'extensions');
    if (cleanExt && typeof cleanExt === 'object') {
      Object.assign(extensions, cleanExt);
    }
  }

  for (const [key, val] of Object.entries(raw)) {
    if (knownTopKeys.has(key) || FORBIDDEN_KEYS.has(key)) continue;
    const cleanVal = sanitizeExtensionValue(val, errors, warnings, key);
    if (cleanVal !== undefined) {
      extensions[key] = cleanVal;
      warnings.push(`Preserved unknown top-level field "${key}" under extensions.`);
    } else if (!errors.some((e) => e.field === key || e.field.startsWith(`${key}.`))) {
      ignoredContent.push(`Ignored unsupported top-level field "${key}".`);
    }
  }

  for (const [key, val] of Object.entries(metaRaw)) {
    if (knownMetaKeys.has(key) || FORBIDDEN_KEYS.has(key)) continue;
    const cleanVal = sanitizeExtensionValue(val, errors, warnings, `metadata.${key}`);
    if (cleanVal !== undefined) {
      if (!extensions.metadata || typeof extensions.metadata !== 'object') {
        extensions.metadata = {};
      }
      extensions.metadata[key] = cleanVal;
      warnings.push(`Preserved unknown metadata field "${key}" under extensions.metadata.`);
    } else if (!errors.some((e) => e.field === `metadata.${key}` || e.field.startsWith(`metadata.${key}.`))) {
      ignoredContent.push(`Ignored unsupported metadata field "${key}".`);
    }
  }

  const documents = validateDocumentsCollection(raw.documents, errors);

  const pack = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    id: candidateId,
    metadata: {
      title,
      description,
      version: packVersion,
      author,
      language,
      tags
    },
    world,
    locations,
    entities,
    characters,
    style,
    opening,
    customSections,
    documents,
    extensions,
    source: {
      format: options.sourceFormat,
      filename: options.filename || null,
      importedAt: new Date().toISOString(),
      warnings: [],
      ignoredContent: []
    }
  };

  // Validate serialized metadata size ceiling (no silent truncation)
  const metaBytes = Buffer.byteLength(JSON.stringify(pack), 'utf8');
  if (metaBytes > MAX_METADATA_BYTES) {
    errors.push({
      field: 'root',
      code: 'METADATA_TOO_LARGE',
      message: `Serialized pack metadata (${metaBytes} bytes) exceeds limit of ${MAX_METADATA_BYTES} bytes.`
    });
  }

  walkStringsForWarnings({ ...pack, documents: [] }, '', warnings);

  // Deduplicate warnings / ignored lists preserving order
  const uniqueWarnings = [...new Set(warnings)];
  const uniqueIgnored = [...new Set(ignoredContent)];
  pack.source.warnings = [...uniqueWarnings];
  pack.source.ignoredContent = [...uniqueIgnored];

  return {
    valid: errors.length === 0,
    pack: errors.length === 0 ? pack : null,
    errors,
    warnings: [...uniqueWarnings],
    ignoredContent: [...uniqueIgnored]
  };
}

/**
 * Validate an already-stored pack file when loading from disk.
 * Ensures corrupt or tampered files are flagged without crashing the library.
 * @param {unknown} raw
 * @returns {{ valid: boolean, pack: Record<string, any> | null, errors: any[] }}
 */
export function validateStoredPack(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, pack: null, errors: [{ field: 'root', code: 'CORRUPT_PACK', message: 'Stored pack is not a JSON object.' }] };
  }
  const sourceFormat = raw.source?.format === 'markdown' ? 'markdown' : 'json';
  const result = normalizeAndValidatePack(raw, {
    sourceFormat,
    filename: raw.source?.filename || null,
    parserWarnings: Array.isArray(raw.source?.warnings) ? raw.source.warnings : [],
    ignoredContent: Array.isArray(raw.source?.ignoredContent) ? raw.source.ignoredContent : []
  });
  if (result.valid && raw.source?.importedAt) {
    result.pack.source.importedAt = raw.source.importedAt;
  }
  return { valid: result.valid, pack: result.pack, errors: result.errors };
}
