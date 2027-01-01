import { ROLE_AUTHORITY } from './schema.js';

/**
 * Read-only Narrative Context Interface (v1.1.0).
 *
 * Guarantees:
 * - Preserves ALL legacy 1.0.0 keys unchanged (worldOverview, canonicalFacts,
 *   locations, entities, characters, styleGuidance, opening, customSections, extensions).
 * - Adds documents[] separately without copying legacy fields into documents[] or
 *   allowing document roles to overwrite legacy context.
 * - Derives roleAuthority = "descriptive_only" as a constant (never persisted).
 * - Returns deep-frozen normalized plain data with full provenance.
 */

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}

function clonePlain(value) {
  return JSON.parse(JSON.stringify(value));
}

function filterByIds(items, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return clonePlain(items);
  const allow = new Set(ids.map((id) => String(id).toLowerCase()));
  return clonePlain(items.filter((item) => allow.has(String(item.id).toLowerCase())));
}

function deriveBlockIdsForRange(blocks, range) {
  const out = [];
  for (let i = range.startOrder; i <= range.endOrder && i < blocks.length; i += 1) {
    out.push(blocks[i].id);
  }
  return out;
}

export async function getNarrativeContext(narrativeService, options = {}) {
  let targetPackId = options.packId;
  if (!targetPackId) {
    const listing = await narrativeService.list();
    targetPackId = listing.activePackId;
  }

  if (!targetPackId) {
    return null;
  }

  // Read full stored pack (including blocks/sections) directly from store
  const packRes = await narrativeService.store.getPack(targetPackId);
  if (!packRes.found) {
    const err = new Error(`Narrative pack "${targetPackId}" was not found.`);
    err.statusCode = 404;
    err.code = 'PACK_NOT_FOUND';
    throw err;
  }
  if (!packRes.valid || !packRes.pack) {
    const err = new Error(packRes.error || `Narrative pack "${targetPackId}" is unreadable.`);
    err.statusCode = 422;
    err.code = 'CORRUPT_PACK';
    throw err;
  }

  const pack = packRes.pack;
  const baseProv = {
    packId: pack.id,
    packVersion: pack.metadata.version,
    schemaVersion: pack.schemaVersion,
    sourceFormat: pack.source.format,
    importedAt: pack.source.importedAt
  };

  const locations = filterByIds(pack.locations, options.locationIds);
  const entities = filterByIds(pack.entities, options.entityIds);
  const characters = filterByIds(pack.characters, options.characterIds);

  const provenance = [
    { section: 'metadata', ...baseProv },
    { section: 'worldOverview', ...baseProv },
    { section: 'canonicalFacts', ...baseProv },
    ...locations.map((l) => ({ section: `locations:${l.id}`, ...baseProv })),
    ...entities.map((e) => ({ section: `entities:${e.id}`, ...baseProv })),
    ...characters.map((c) => ({ section: `characters:${c.id}`, ...baseProv })),
    { section: 'styleGuidance', ...baseProv },
    { section: 'opening', ...baseProv }
  ];

  const documents = (Array.isArray(pack.documents) ? pack.documents : [])
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((doc) => {
      const sectionContext = doc.sections.map((sec) => {
        const blockIds = deriveBlockIdsForRange(doc.blocks, sec.blockRange);
        provenance.push({
          section: `documents:${doc.id}:${sec.id}`,
          packId: pack.id,
          packVersion: pack.metadata.version,
          schemaVersion: pack.schemaVersion,
          documentId: doc.id,
          documentTitle: doc.title,
          documentRole: doc.role,
          roleAuthority: ROLE_AUTHORITY,
          sectionPath: clonePlain(sec.path),
          blockIds,
          lineStart: sec.lineStart,
          lineEnd: sec.lineEnd,
          sha256: doc.rawStorage.sha256,
          sourceFormat: doc.sourceFormat
        });
        return {
          id: sec.id,
          parentId: sec.parentId,
          depth: sec.depth,
          title: sec.title,
          path: clonePlain(sec.path),
          blockIds,
          lineStart: sec.lineStart,
          lineEnd: sec.lineEnd
        };
      });

      if (doc.sections.length === 0) {
        provenance.push({
          section: `documents:${doc.id}`,
          packId: pack.id,
          packVersion: pack.metadata.version,
          schemaVersion: pack.schemaVersion,
          documentId: doc.id,
          documentTitle: doc.title,
          documentRole: doc.role,
          roleAuthority: ROLE_AUTHORITY,
          sectionPath: [],
          blockIds: doc.blocks.map((b) => b.id),
          lineStart: doc.blocks[0]?.lineStart || 0,
          lineEnd: doc.blocks[doc.blocks.length - 1]?.lineEnd || 0,
          sha256: doc.rawStorage.sha256,
          sourceFormat: doc.sourceFormat
        });
      }

      return {
        id: doc.id,
        title: doc.title,
        role: doc.role,
        roleAuthority: ROLE_AUTHORITY,
        order: doc.order,
        sourceFormat: doc.sourceFormat,
        sha256: doc.rawStorage.sha256,
        relationships: clonePlain(doc.relationships || []),
        sections: sectionContext
      };
    });

  return deepFreeze({
    trustBoundary: {
      dataClassification: 'untrusted_narrative_data',
      executableInstructions: false,
      mayOverrideSystemRules: false
    },
    pack: {
      id: pack.id,
      schemaVersion: pack.schemaVersion,
      title: pack.metadata.title,
      description: pack.metadata.description,
      version: pack.metadata.version,
      author: pack.metadata.author,
      language: pack.metadata.language,
      tags: clonePlain(pack.metadata.tags)
    },
    worldOverview: {
      overview: pack.world.overview,
      setting: pack.world.setting,
      history: clonePlain(pack.world.history),
      timeline: clonePlain(pack.world.timeline)
    },
    canonicalFacts: {
      rules: clonePlain(pack.world.rules),
      facts: clonePlain(pack.world.facts)
    },
    locations,
    entities,
    characters,
    styleGuidance: {
      tone: pack.style.tone,
      genre: clonePlain(pack.style.genre),
      themes: clonePlain(pack.style.themes),
      guidance: clonePlain(pack.style.guidance)
    },
    opening: {
      scenario: pack.opening.scenario,
      startingContext: pack.opening.startingContext
    },
    customSections: clonePlain(pack.customSections),
    extensions: clonePlain(pack.extensions || {}),
    documents,
    provenance
  });
}
