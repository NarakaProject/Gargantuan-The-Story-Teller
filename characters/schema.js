import { slugify } from '../narratives/schema.js';

/**
 * Character Domain Model (independent schema v1.0.0).
 *
 * Strictly separates:
 * - epistemicStatus: "explicit" | "inferred" | "unresolved"
 * - origin: "legacy_pack" | "document_discovered" | "user_created" | "user_manual" | "user_confirmed" | "generated"
 *
 * Never mutates Narrative Pack records.
 */

export const CHARACTER_SCHEMA_VERSION = '1.0.0';
export const INTEGRATION_SCHEMA_VERSION = '1.0.0';
export const SESSION_DRAFT_SCHEMA_VERSION = '1.0.0';
export const MAX_INTEGRATION_REVISIONS = 5;

export const EPISTEMIC_STATUSES = Object.freeze(new Set(['explicit', 'inferred', 'unresolved']));
export const CHARACTER_ORIGINS = Object.freeze(new Set([
  'legacy_pack',
  'document_discovered',
  'user_created',
  'user_manual',
  'user_confirmed',
  'generated'
]));

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CHAR_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

export function cleanCharText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

export function normalizeIdentityKey(name) {
  return cleanCharText(name)
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function hasForbiddenKeys(obj) {
  if (!obj || typeof obj !== 'object') return false;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
  }
  return false;
}

function normalizeStringList(raw) {
  if (raw === undefined || raw === null) return [];
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,\n]+/) : [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const cleaned = cleanCharText(item);
    if (!cleaned) continue;
    const k = cleaned.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(cleaned);
  }
  return out;
}

/**
 * Validate provenance strictly according to origin without allowing fabricated fields.
 * @param {Record<string, any>} provenance
 * @param {string} origin
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateProvenance(provenance, origin) {
  const errors = [];
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) {
    return { valid: false, errors: ['Provenance must be a plain object.'] };
  }
  if (!CHARACTER_ORIGINS.has(origin)) {
    return { valid: false, errors: [`Invalid origin "${origin}".`] };
  }

  if (origin === 'legacy_pack') {
    if (!provenance.packId || typeof provenance.packId !== 'string') errors.push('legacy_pack provenance requires packId.');
    if (!provenance.packSchemaVersion || typeof provenance.packSchemaVersion !== 'string') errors.push('legacy_pack provenance requires packSchemaVersion.');
    if (!provenance.sourcePath || typeof provenance.sourcePath !== 'string') errors.push('legacy_pack provenance requires exact sourcePath.');
    if (provenance.documentId || provenance.sha256 || (Array.isArray(provenance.blockIds) && provenance.blockIds.length > 0)) {
      errors.push('legacy_pack provenance must not fabricate documentId, blockIds, or sha256.');
    }
  } else if (origin === 'document_discovered') {
    if (!provenance.documentId) errors.push('document_discovered provenance requires documentId.');
    if (!provenance.documentTitle) errors.push('document_discovered provenance requires documentTitle.');
    if (!Array.isArray(provenance.sectionPath)) errors.push('document_discovered provenance requires sectionPath array.');
    if (!Array.isArray(provenance.blockIds) || provenance.blockIds.length === 0) errors.push('document_discovered provenance requires non-empty blockIds.');
    if (!Number.isInteger(provenance.lineStart) || !Number.isInteger(provenance.lineEnd) || provenance.lineStart < 1 || provenance.lineEnd < provenance.lineStart) {
      errors.push('document_discovered provenance requires valid lineStart/lineEnd.');
    }
    if (typeof provenance.sha256 !== 'string' || !SHA256_RE.test(provenance.sha256)) {
      errors.push('document_discovered provenance requires 64-char hex sha256.');
    }
    if (provenance.sourceFormat !== 'markdown' && provenance.sourceFormat !== 'plaintext') {
      errors.push('document_discovered provenance requires sourceFormat ("markdown" | "plaintext").');
    }
  } else if (origin === 'generated') {
    if (!provenance.requestId || typeof provenance.requestId !== 'string') {
      errors.push('generated provenance requires requestId.');
    }
    if (!provenance.integrationId || typeof provenance.integrationId !== 'string') {
      errors.push('generated provenance requires integrationId.');
    }
  } else if (origin === 'user_confirmed') {
    if (!provenance.packId) errors.push('user_confirmed provenance requires packId.');
    if (!provenance.confirmedAt) errors.push('user_confirmed provenance requires confirmedAt timestamp.');
  } else if (origin === 'user_created' || origin === 'user_manual') {
    if (!provenance.packId) errors.push(`${origin} provenance requires packId.`);
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Deterministic, read-only adapter projecting legacy pack.characters[index]
 * into the canonical Character domain model without mutating the Narrative Pack.
 * @param {Record<string, any>} legacyChar
 * @param {number} index
 * @param {Record<string, any>} pack
 */
export function projectLegacyCharacter(legacyChar, index, pack) {
  const basePath = `characters[${index}]`;
  const mkProv = (field) => ({
    kind: 'legacy_pack',
    packId: pack.id,
    packSchemaVersion: pack.schemaVersion,
    sourcePath: field ? `${basePath}.${field}` : basePath
  });

  const facts = [];
  if (legacyChar.role) {
    facts.push({
      id: `fact_${legacyChar.id}_role`,
      field: 'role',
      claim: legacyChar.role,
      epistemicStatus: 'explicit',
      origin: 'legacy_pack',
      provenance: mkProv('role')
    });
  }
  if (legacyChar.personality) {
    facts.push({
      id: `fact_${legacyChar.id}_personality`,
      field: 'personality',
      claim: legacyChar.personality,
      epistemicStatus: 'explicit',
      origin: 'legacy_pack',
      provenance: mkProv('personality')
    });
  }
  if (legacyChar.background) {
    facts.push({
      id: `fact_${legacyChar.id}_background`,
      field: 'background',
      claim: legacyChar.background,
      epistemicStatus: 'explicit',
      origin: 'legacy_pack',
      provenance: mkProv('background')
    });
  }

  const relationships = (Array.isArray(legacyChar.relationships) ? legacyChar.relationships : []).map((rel, rIdx) => ({
    id: `crel_${legacyChar.id}_${rIdx}`,
    targetCharacterId: null, // resolved against pack character names deterministically during discovery
    targetName: cleanCharText(rel.target || ''),
    summary: cleanCharText(rel.summary || ''),
    epistemicStatus: 'explicit',
    origin: 'legacy_pack',
    provenance: mkProv(`relationships[${rIdx}]`)
  }));

  const knows = (Array.isArray(legacyChar.knowledge?.knows) ? legacyChar.knowledge.knows : []).map((stmt, kIdx) => ({
    id: `know_${legacyChar.id}_${kIdx}`,
    statement: cleanCharText(stmt),
    epistemicStatus: 'explicit',
    origin: 'legacy_pack',
    provenance: mkProv(`knowledge.knows[${kIdx}]`)
  }));

  const doesNotKnow = (Array.isArray(legacyChar.knowledge?.doesNotKnow) ? legacyChar.knowledge.doesNotKnow : []).map((stmt, kIdx) => ({
    id: `unk_${legacyChar.id}_${kIdx}`,
    statement: cleanCharText(stmt),
    epistemicStatus: 'explicit',
    origin: 'legacy_pack',
    provenance: mkProv(`knowledge.doesNotKnow[${kIdx}]`)
  }));

  return {
    schemaVersion: CHARACTER_SCHEMA_VERSION,
    id: legacyChar.id,
    packId: pack.id,
    origin: 'legacy_pack',
    epistemicStatus: 'explicit',
    identity: {
      displayName: cleanCharText(legacyChar.name),
      aliases: [],
      titles: [],
      normalizedKey: normalizeIdentityKey(legacyChar.name)
    },
    profile: {
      role: cleanCharText(legacyChar.role || ''),
      personality: cleanCharText(legacyChar.personality || ''),
      appearance: '',
      background: cleanCharText(legacyChar.background || ''),
      motivations: [],
      skills: [],
      notes: ''
    },
    relationships,
    knowledge: { knows, doesNotKnow },
    temporalStates: [],
    facts,
    ambiguities: [],
    conflicts: [],
    provenance: mkProv('')
  };
}

/**
 * Validate and build a server-owned user-created character record.
 * Strictly ignores any client-supplied origin, epistemicStatus, or provenance.
 * @param {Record<string, any>} input
 * @param {string} packId
 */
export function buildUserCharacterRecord(input, packId) {
  const errors = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, character: null, errors: [{ field: 'root', code: 'INVALID_CHARACTER', message: 'Character payload must be a JSON object.' }] };
  }
  if (hasForbiddenKeys(input)) {
    return { valid: false, character: null, errors: [{ field: 'root', code: 'FORBIDDEN_KEY', message: 'Forbidden key detected.' }] };
  }

  const displayName = cleanCharText(input.displayName || input.name || '');
  if (!displayName) {
    errors.push({ field: 'displayName', code: 'MISSING_REQUIRED_FIELD', message: 'Character displayName is required.' });
  }

  const rawId = input.id !== undefined && input.id !== null && String(input.id).trim() !== ''
    ? cleanCharText(String(input.id)).toLowerCase()
    : slugify(displayName, 'character');

  if (!CHAR_ID_RE.test(rawId)) {
    errors.push({ field: 'id', code: 'INVALID_CHARACTER_ID', message: 'Character ID must be 2–64 chars using lowercase letters, numbers, hyphens, or underscores.' });
  }

  const aliases = normalizeStringList(input.aliases);
  const titles = normalizeStringList(input.titles);
  const role = cleanCharText(input.role || '');
  const personality = cleanCharText(input.personality || '');
  const appearance = cleanCharText(input.appearance || '');
  const background = cleanCharText(input.background || '');
  const notes = cleanCharText(input.notes || '');
  const motivations = normalizeStringList(input.motivations);
  const skills = normalizeStringList(input.skills);

  const nowIso = new Date().toISOString();
  const baseProv = {
    kind: 'user_created',
    packId,
    createdAt: nowIso
  };

  const relationships = [];
  if (Array.isArray(input.relationships)) {
    for (let i = 0; i < input.relationships.length; i += 1) {
      const r = input.relationships[i];
      if (!r || typeof r !== 'object') {
        errors.push({ field: `relationships[${i}]`, code: 'INVALID_RELATIONSHIP', message: 'Relationship must be an object.' });
        continue;
      }
      const targetCharacterId = r.targetCharacterId ? cleanCharText(String(r.targetCharacterId)).toLowerCase() : null;
      const targetName = cleanCharText(r.targetName || r.target || '');
      const summary = cleanCharText(r.summary || '');
      if (!targetCharacterId && !targetName) {
        errors.push({ field: `relationships[${i}]`, code: 'INVALID_RELATIONSHIP', message: 'Relationship requires targetCharacterId or targetName.' });
        continue;
      }
      relationships.push({
        id: `crel_${rawId}_${i}`,
        targetCharacterId,
        targetName,
        summary,
        epistemicStatus: 'explicit',
        origin: 'user_created',
        provenance: { ...baseProv, field: `relationships[${i}]` }
      });
    }
  }

  const knows = normalizeStringList(input.knowledge?.knows).map((statement, i) => ({
    id: `know_${rawId}_${i}`,
    statement,
    epistemicStatus: 'explicit',
    origin: 'user_created',
    provenance: { ...baseProv, field: `knowledge.knows[${i}]` }
  }));

  const doesNotKnow = normalizeStringList(input.knowledge?.doesNotKnow).map((statement, i) => ({
    id: `unk_${rawId}_${i}`,
    statement,
    epistemicStatus: 'explicit',
    origin: 'user_created',
    provenance: { ...baseProv, field: `knowledge.doesNotKnow[${i}]` }
  }));

  const temporalStates = [];
  if (Array.isArray(input.temporalStates)) {
    for (let i = 0; i < input.temporalStates.length; i += 1) {
      const ts = input.temporalStates[i];
      if (!ts || typeof ts !== 'object') continue;
      const anchorLabel = cleanCharText(ts.anchorLabel || '');
      const stateSummary = cleanCharText(ts.stateSummary || '');
      if (!anchorLabel || !stateSummary) {
        errors.push({ field: `temporalStates[${i}]`, code: 'INVALID_TEMPORAL_STATE', message: 'Temporal state requires anchorLabel and stateSummary.' });
        continue;
      }
      const allowedAnchorTypes = new Set(['timeline_ref', 'freeform', 'current_opening', 'historical']);
      const anchorType = allowedAnchorTypes.has(ts.anchorType) ? ts.anchorType : 'freeform';
      temporalStates.push({
        id: `tstate_${rawId}_${i}`,
        anchorLabel,
        anchorType,
        stateSummary,
        epistemicStatus: 'explicit',
        origin: 'user_created',
        provenance: { ...baseProv, field: `temporalStates[${i}]` }
      });
    }
  }

  if (errors.length > 0) {
    return { valid: false, character: null, errors };
  }

  const facts = [];
  if (role) facts.push({ id: `fact_${rawId}_role`, field: 'role', claim: role, epistemicStatus: 'explicit', origin: 'user_created', provenance: { ...baseProv, field: 'role' } });
  if (personality) facts.push({ id: `fact_${rawId}_personality`, field: 'personality', claim: personality, epistemicStatus: 'explicit', origin: 'user_created', provenance: { ...baseProv, field: 'personality' } });
  if (background) facts.push({ id: `fact_${rawId}_background`, field: 'background', claim: background, epistemicStatus: 'explicit', origin: 'user_created', provenance: { ...baseProv, field: 'background' } });

  return {
    valid: true,
    errors: [],
    character: {
      schemaVersion: CHARACTER_SCHEMA_VERSION,
      id: rawId,
      packId,
      origin: 'user_created',
      epistemicStatus: 'explicit',
      identity: {
        displayName,
        aliases,
        titles,
        normalizedKey: normalizeIdentityKey(displayName)
      },
      profile: {
        role,
        personality,
        appearance,
        background,
        motivations,
        skills,
        notes
      },
      relationships,
      knowledge: { knows, doesNotKnow },
      temporalStates,
      facts,
      ambiguities: [],
      conflicts: [],
      provenance: baseProv,
      createdAt: nowIso
    }
  };
}
