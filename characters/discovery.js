import { slugify } from '../narratives/schema.js';
import { canonicalSha256 } from '../utils/canonical-json.js';
import {
  CHARACTER_SCHEMA_VERSION,
  cleanCharText,
  normalizeIdentityKey,
  projectLegacyCharacter
} from './schema.js';

/**
 * Conservative, deterministic Character Discovery across:
 * 1. Legacy `pack.characters[]` (projected read-only)
 * 2. Explicit document sections titled "Characters" / "NPCs" / "Cast"
 * 3. Explicit key lines ("Character:", "Name:", "Role:") inside documents
 * 4. User-created character records
 *
 * Explicitly does NOT perform unrestricted capitalized-noun extraction.
 * Document-derived hits remain unconfirmed candidates until user review.
 */

const CHARACTER_SECTION_TITLE_RE = /^(?:characters?|npcs?|cast|dramatis\s+personae)$/i;
const EXPLICIT_CHAR_LINE_RE = /^(?:\*\*|__)?(?:character|npc|name)(?:\*\*|__)?:\s*(.+)$/i;
const EXPLICIT_ROLE_LINE_RE = /^(?:\*\*|__)?role(?:\*\*|__)?:\s*(.+)$/i;

function buildDocProvenance(pack, doc, sectionPath, blockIds, lineStart, lineEnd) {
  return {
    kind: 'document_discovered',
    packId: pack.id,
    packSchemaVersion: pack.schemaVersion,
    documentId: doc.id,
    documentTitle: doc.title,
    documentRole: doc.role,
    sectionPath: Array.isArray(sectionPath) ? [...sectionPath] : [],
    blockIds: [...blockIds],
    lineStart,
    lineEnd,
    sha256: doc.rawStorage.sha256,
    sourceFormat: doc.sourceFormat
  };
}

/**
 * Discover character candidates deterministically without auto-merging across documents.
 * @param {Record<string, any>} pack - full stored pack including documents[]
 * @param {Array<Record<string, any>>} userCharacters - persisted user-created characters
 */
export function discoverCharacterCandidates(pack, userCharacters = []) {
  const candidates = [];
  const legacyList = Array.isArray(pack.characters) ? pack.characters : [];

  // 1. Legacy pack.characters[] (read-only projections)
  const legacyByNormalized = new Map();
  for (let i = 0; i < legacyList.length; i += 1) {
    const projected = projectLegacyCharacter(legacyList[i], i, pack);
    legacyByNormalized.set(projected.identity.normalizedKey, projected.id);
    candidates.push({
      candidateId: `cand_legacy_${projected.id}`,
      candidateType: 'legacy_character',
      confirmed: true,
      character: projected
    });
  }

  // Link legacy relationship target names deterministically where exact normalized match exists
  for (const cand of candidates) {
    for (const rel of cand.character.relationships) {
      if (!rel.targetCharacterId && rel.targetName) {
        const matchId = legacyByNormalized.get(normalizeIdentityKey(rel.targetName));
        if (matchId) rel.targetCharacterId = matchId;
      }
    }
  }

  // 2 & 3. Explicit document headings ("Characters"/"NPCs") and explicit "Character:" / "Role:" lines
  // Uses stable composite source identity hashes (no global counter, no mutable line numbers).
  const docs = Array.isArray(pack.documents) ? [...pack.documents].sort((a, b) => a.order - b.order) : [];
  const usedCandidateCounts = new Map();
  const nextStableId = (prefix, parts) => {
    const base = canonicalSha256(parts).slice(0, 16);
    const key = `${prefix}_${base}`;
    const count = usedCandidateCounts.get(key) || 0;
    usedCandidateCounts.set(key, count + 1);
    return count === 0 ? key : `${key}_${count}`;
  };

  for (const doc of docs) {
    const blocks = Array.isArray(doc.blocks) ? doc.blocks : [];
    const sections = Array.isArray(doc.sections) ? doc.sections : [];
    const consumedBlockIds = new Set();

    // Strategy A: child headings directly under a Characters / NPCs section
    for (const sec of sections) {
      const normalizedTitle = cleanCharText(sec.title).replace(/^\d+(?:\.\d+)*\.?\s*/, '');
      if (!CHARACTER_SECTION_TITLE_RE.test(normalizedTitle)) continue;

      const childSections = sections.filter((s) => s.parentId === sec.id);
      for (const child of childSections) {
        const name = cleanCharText(child.title).replace(/^\d+(?:\.\d+)*\.?\s*/, '');
        if (!name || name.length > 80) continue;

        const blockIds = [];
        let role = '';
        const notes = [];
        for (let ord = child.blockRange.startOrder; ord <= child.blockRange.endOrder && ord < blocks.length; ord += 1) {
          const blk = blocks[ord];
          blockIds.push(blk.id);
          consumedBlockIds.add(blk.id);
          if (blk.id === child.headingBlockId || blk.type === 'blank') continue;
          const lines = (blk.plainText || '').split('\n');
          for (const line of lines) {
            const roleMatch = EXPLICIT_ROLE_LINE_RE.exec(line.trim());
            if (roleMatch && !role) {
              role = cleanCharText(roleMatch[1]);
            } else if (line.trim()) {
              notes.push(line.trim());
            }
          }
        }

        const prov = buildDocProvenance(pack, doc, child.path, blockIds, child.lineStart, child.lineEnd);
        const normName = normalizeIdentityKey(name);
        const stableKey = nextStableId('sec', [doc.id, child.id, normName]);
        const candidateId = `cand_${stableKey}`;
        const charId = `docchar_${stableKey}`;

        candidates.push({
          candidateId,
          candidateType: 'document_character_candidate',
          confirmed: false,
          character: {
            schemaVersion: CHARACTER_SCHEMA_VERSION,
            id: charId,
            packId: pack.id,
            origin: 'document_discovered',
            epistemicStatus: 'unresolved',
            identity: {
              displayName: name,
              aliases: [],
              titles: [],
              normalizedKey: normName
            },
            profile: {
              role,
              personality: '',
              appearance: '',
              background: notes.join('\n'),
              motivations: [],
              skills: [],
              notes: ''
            },
            relationships: [],
            knowledge: { knows: [], doesNotKnow: [] },
            temporalStates: [],
            facts: [
              {
                id: `fact_${stableKey}_name`,
                field: 'displayName',
                claim: name,
                epistemicStatus: 'explicit',
                origin: 'document_discovered',
                provenance: prov
              },
              ...(role
                ? [{
                    id: `fact_${stableKey}_role`,
                    field: 'role',
                    claim: role,
                    epistemicStatus: 'explicit',
                    origin: 'document_discovered',
                    provenance: prov
                  }]
                : [])
            ],
            ambiguities: ['Discovered from document heading; identity requires user confirmation.'],
            conflicts: [],
            provenance: prov
          }
        });
      }
    }

    // Strategy B: explicit "Character: <Name>" lines outside consumed Character sections
    // Scans individual lines inside multi-line paragraph blocks as well as standalone blocks.
    for (let i = 0; i < blocks.length; i += 1) {
      const blk = blocks[i];
      if (consumedBlockIds.has(blk.id) || !blk.plainText) continue;
      const lines = blk.plainText.split('\n');
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        const charMatch = EXPLICIT_CHAR_LINE_RE.exec(lines[lineIdx].trim());
        if (!charMatch) continue;
        const name = cleanCharText(charMatch[1]);
        if (!name || name.length > 80) continue;

        let role = '';
        const usedIds = [blk.id];
        let endLine = blk.lineEnd;
        if (lineIdx + 1 < lines.length) {
          const sameBlkRole = EXPLICIT_ROLE_LINE_RE.exec(lines[lineIdx + 1].trim());
          if (sameBlkRole) {
            role = cleanCharText(sameBlkRole[1]);
          }
        } else if (i + 1 < blocks.length) {
          const nextBlk = blocks[i + 1];
          const nextLines = (nextBlk.plainText || '').split('\n');
          const roleMatch = EXPLICIT_ROLE_LINE_RE.exec((nextLines[0] || '').trim());
          if (roleMatch) {
            role = cleanCharText(roleMatch[1]);
            usedIds.push(nextBlk.id);
            endLine = nextBlk.lineEnd;
          }
        }

        const containingSection = sections.find(
          (s) => blk.order >= s.blockRange.startOrder && blk.order <= s.blockRange.endOrder
        );
        const prov = buildDocProvenance(
          pack,
          doc,
          containingSection ? containingSection.path : [],
          usedIds,
          blk.lineStart,
          endLine
        );

        const normName = normalizeIdentityKey(name);
        const sectionKey = containingSection ? containingSection.id : 'root';
        const stableKey = nextStableId('line', [doc.id, sectionKey, normName]);
        candidates.push({
          candidateId: `cand_${stableKey}`,
          candidateType: 'document_character_candidate',
          confirmed: false,
          character: {
            schemaVersion: CHARACTER_SCHEMA_VERSION,
            id: `docchar_${stableKey}`,
            packId: pack.id,
            origin: 'document_discovered',
            epistemicStatus: 'unresolved',
            identity: {
              displayName: name,
              aliases: [],
              titles: [],
              normalizedKey: normName
            },
            profile: {
              role,
              personality: '',
              appearance: '',
              background: '',
              motivations: [],
              skills: [],
              notes: ''
            },
            relationships: [],
            knowledge: { knows: [], doesNotKnow: [] },
            temporalStates: [],
            facts: [
              {
                id: `fact_${stableKey}_name`,
                field: 'displayName',
                claim: name,
                epistemicStatus: 'explicit',
                origin: 'document_discovered',
                provenance: prov
              },
              ...(role
                ? [{
                    id: `fact_${stableKey}_role`,
                    field: 'role',
                    claim: role,
                    epistemicStatus: 'explicit',
                    origin: 'document_discovered',
                    provenance: prov
                  }]
                : [])
            ],
            ambiguities: ['Discovered from explicit Character: key line; identity requires user confirmation.'],
            conflicts: [],
            provenance: prov
          }
        });
      }
    }
  }

  // 4. User-created character records
  for (const uc of userCharacters) {
    candidates.push({
      candidateId: `cand_user_${uc.id}`,
      candidateType: 'user_character',
      confirmed: true,
      character: uc
    });
  }

  return candidates;
}
