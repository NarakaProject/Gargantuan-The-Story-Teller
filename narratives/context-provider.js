import crypto from 'node:crypto';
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

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'about', 'what', 'when', 'where',
  'have', 'will', 'were', 'been', 'they', 'them', 'then', 'than', 'also', 'just', 'like', 'some', 'very',
  'dan', 'yang', 'dari', 'dengan', 'untuk', 'pada', 'atau', 'ini', 'itu', 'ke', 'di', 'nya', 'tidak', 'ada', 'sudah'
]);

function tokenizeSearchTerms(rawValues) {
  const seen = new Set();
  const terms = [];
  for (const raw of rawValues) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    const parts = cleaned.split(/[^a-z0-9]+/i);
    for (const p of parts) {
      if (p.length < 3 || STOP_WORDS.has(p) || seen.has(p)) continue;
      seen.add(p);
      terms.push(p);
    }
  }
  return terms;
}

function truncateUtf8Safe(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false, byteLength: buf.byteLength };
  }
  let end = Math.max(0, maxBytes);
  // Walk back while pointing inside a UTF-8 continuation byte (10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end).toString('utf8');
  return { text: sliced, truncated: true, byteLength: end };
}

function scoreExcerptCandidate(haystack, titleText, terms, explicitMatch) {
  let score = explicitMatch ? 100 : 0;
  if (terms.length === 0) return score;
  const lowerBody = haystack.toLowerCase();
  const lowerTitle = titleText.toLowerCase();
  for (const term of terms) {
    if (lowerTitle.includes(term)) score += 6;
    if (lowerBody.includes(term)) score += 2;
  }
  return score;
}

/**
 * Deterministic, read-only document excerpt reader (M5.0).
 * Reads verified raw sidecar bytes under NarrativeStore read leases without mutating canon.
 *
 * @param {import('../storage/narratives-store.js').NarrativeStore} narrativeStore
 * @param {string} packId
 * @param {{
 *   query?: string,
 *   keywords?: string[],
 *   sectionIds?: string[],
 *   maxBytes?: number,
 *   maxExcerpts?: number,
 *   perExcerptMaxBytes?: number
 * }} [options]
 */
export async function getDocumentExcerpts(narrativeStore, packId, options = {}) {
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : 12 * 1024;
  const maxExcerpts = Number.isInteger(options.maxExcerpts) && options.maxExcerpts > 0 ? options.maxExcerpts : 6;
  const perExcerptMaxBytes = Number.isInteger(options.perExcerptMaxBytes) && options.perExcerptMaxBytes > 0
    ? Math.min(options.perExcerptMaxBytes, maxBytes)
    : Math.min(4 * 1024, maxBytes);

  const packRes = await narrativeStore.getPack(packId);
  if (!packRes.found || !packRes.valid || !packRes.pack) {
    return [];
  }

  const docs = (Array.isArray(packRes.pack.documents) ? packRes.pack.documents : [])
    .slice()
    .sort((a, b) => a.order - b.order);
  if (docs.length === 0) return [];

  const terms = tokenizeSearchTerms([
    options.query || '',
    ...(Array.isArray(options.keywords) ? options.keywords : [])
  ]);
  const sectionAllow = new Set(
    (Array.isArray(options.sectionIds) ? options.sectionIds : []).map((s) => String(s).trim()).filter(Boolean)
  );

  const candidates = [];
  for (const doc of docs) {
    await narrativeStore.withDocumentReadLease(packId, doc.id, async ({ rawBuffer }) => {
      const blocks = Array.isArray(doc.blocks) ? doc.blocks : [];
      const sections = Array.isArray(doc.sections) ? doc.sections : [];

      if (sections.length === 0) {
        const text = rawBuffer.toString('utf8').trim();
        if (!text) return;
        const first = blocks[0];
        const last = blocks[blocks.length - 1];
        candidates.push({
          docOrder: doc.order,
          startOrder: first?.order ?? 0,
          documentId: doc.id,
          documentTitle: doc.title,
          documentSha256: doc.rawStorage.sha256,
          role: doc.role,
          roleAuthority: ROLE_AUTHORITY,
          sourceFormat: doc.sourceFormat,
          sectionId: null,
          sectionTitle: doc.title,
          sectionPath: [],
          lineStart: first?.lineStart ?? 1,
          lineEnd: last?.lineEnd ?? 1,
          byteStart: 0,
          byteEnd: rawBuffer.byteLength,
          rawText: text,
          score: scoreExcerptCandidate(text, doc.title, terms, sectionAllow.has(doc.id))
        });
        return;
      }

      for (const sec of sections) {
        const startOrder = sec.blockRange?.startOrder ?? 0;
        const endOrder = sec.blockRange?.endOrder ?? startOrder;
        const matchedBlocks = blocks.filter((b) => b.order >= startOrder && b.order <= endOrder);
        if (matchedBlocks.length === 0) continue;
        const byteStart = matchedBlocks[0].byteStart;
        const byteEnd = matchedBlocks[matchedBlocks.length - 1].byteEnd;
        const text = rawBuffer.subarray(byteStart, byteEnd).toString('utf8').trim();
        if (!text) continue;
        const explicit = sectionAllow.has(sec.id) || sectionAllow.has(`${doc.id}:${sec.id}`);
        const titleStr = [doc.title, sec.title, ...(Array.isArray(sec.path) ? sec.path : [])].join(' ');
        candidates.push({
          docOrder: doc.order,
          startOrder,
          documentId: doc.id,
          documentTitle: doc.title,
          documentSha256: doc.rawStorage.sha256,
          role: doc.role,
          roleAuthority: ROLE_AUTHORITY,
          sourceFormat: doc.sourceFormat,
          sectionId: sec.id,
          sectionTitle: sec.title,
          sectionPath: clonePlain(sec.path || []),
          lineStart: sec.lineStart,
          lineEnd: sec.lineEnd,
          byteStart,
          byteEnd,
          rawText: text,
          score: scoreExcerptCandidate(text, titleStr, terms, explicit)
        });
      }
    });
  }

  // Deterministic ordering: score desc, docOrder asc, startOrder asc, documentId asc, sectionId asc
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.docOrder !== b.docOrder) return a.docOrder - b.docOrder;
    if (a.startOrder !== b.startOrder) return a.startOrder - b.startOrder;
    const docCmp = a.documentId.localeCompare(b.documentId);
    if (docCmp !== 0) return docCmp;
    return String(a.sectionId || '').localeCompare(String(b.sectionId || ''));
  });

  const selected = [];
  let usedBytes = 0;

  for (const cand of candidates) {
    if (selected.length >= maxExcerpts) break;
    const remaining = maxBytes - usedBytes;
    if (remaining <= 0) break;
    const budget = Math.min(perExcerptMaxBytes, remaining);
    const { text, truncated, byteLength } = truncateUtf8Safe(cand.rawText, budget);
    if (!text) continue;
    const excerptSha256 = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
    usedBytes += byteLength;
    selected.push({
      documentId: cand.documentId,
      documentTitle: cand.documentTitle,
      documentSha256: cand.documentSha256,
      role: cand.role,
      roleAuthority: cand.roleAuthority,
      sourceFormat: cand.sourceFormat,
      sectionId: cand.sectionId,
      sectionTitle: cand.sectionTitle,
      sectionPath: cand.sectionPath,
      lineStart: cand.lineStart,
      lineEnd: cand.lineEnd,
      byteStart: cand.byteStart,
      byteEnd: cand.byteEnd,
      text,
      truncated,
      excerptSha256,
      score: cand.score
    });
  }

  return selected;
}
