import crypto from 'node:crypto';
import { buildSectionIndex, parseDocumentRaw } from './document-parser.js';
import { parseMarkdownNarrative } from './markdown-parser.js';
import { SAMPLE_NARRATIVE_PACK } from './sample-pack.js';
import {
  ALLOWED_DOCUMENT_ROLES,
  ALLOWED_RELATIONSHIP_TYPES,
  CURRENT_SCHEMA_VERSION,
  MAX_METADATA_BYTES,
  MAX_PACK_TOTAL_BYTES,
  MAX_RELATIONSHIPS_PER_DOC,
  ROLE_AUTHORITY,
  decodeUtf8Import,
  normalizeAndValidatePack,
  sanitizeSourceFilename,
  slugify
} from './schema.js';

const SUPPORTED_FORMATS = new Set(['json', 'markdown']);
const SHA256_HEADER_RE = /^[a-f0-9]{64}$/i;
const DOC_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

function makeError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function summarizeDocument(doc) {
  return {
    id: doc.id,
    title: doc.title,
    titleSource: doc.titleSource,
    role: doc.role,
    roleAuthority: ROLE_AUTHORITY,
    order: doc.order,
    sourceFormat: doc.sourceFormat,
    filename: doc.filename,
    encoding: doc.encoding,
    hasBom: doc.hasBom,
    hasTrailingNewline: doc.hasTrailingNewline,
    byteLength: doc.rawStorage.byteLength,
    sha256: doc.rawStorage.sha256,
    revision: doc.rawStorage.revision,
    counts: {
      blocks: doc.blocks.length,
      sections: doc.sections.length,
      headingCandidates: doc.headingCandidates.length,
      ambiguities: doc.ambiguities.length,
      warnings: doc.warnings.length,
      relationships: (doc.relationships || []).length
    },
    relationships: doc.relationships || [],
    committedAt: doc.committedAt
  };
}

function summarizePack(pack, activePackId) {
  const docs = Array.isArray(pack.documents) ? pack.documents : [];
  return {
    id: pack.id,
    schemaVersion: pack.schemaVersion,
    title: pack.metadata.title,
    description: pack.metadata.description,
    version: pack.metadata.version,
    author: pack.metadata.author,
    language: pack.metadata.language,
    tags: pack.metadata.tags,
    counts: {
      locations: pack.locations.length,
      entities: pack.entities.length,
      characters: pack.characters.length,
      rules: pack.world.rules.length,
      facts: pack.world.facts.length,
      customSections: pack.customSections.length,
      documents: docs.length
    },
    source: {
      format: pack.source.format,
      filename: pack.source.filename,
      importedAt: pack.source.importedAt,
      warningCount: pack.source.warnings.length
    },
    active: pack.id === activePackId
  };
}

function verifyExpectedSha256(expectedHeader, rawBuffer) {
  if (typeof expectedHeader !== 'string' || expectedHeader.trim().length === 0) {
    throw makeError(400, 'MISSING_EXPECTED_HASH', 'Missing required X-Expected-SHA256 header.');
  }
  const normalizedExpected = expectedHeader.trim().toLowerCase();
  if (!SHA256_HEADER_RE.test(normalizedExpected)) {
    throw makeError(400, 'INVALID_EXPECTED_HASH', 'X-Expected-SHA256 must be a valid 64-character hex digest.');
  }
  const actualBuf = crypto.createHash('sha256').update(rawBuffer).digest();
  const expectedBuf = Buffer.from(normalizedExpected, 'hex');
  if (!crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw makeError(409, 'CONTENT_HASH_MISMATCH', 'Uploaded bytes do not match X-Expected-SHA256 from preview.');
  }
  return actualBuf.toString('hex');
}

function validateOrderInput(rawOrder, maxInclusive) {
  if (rawOrder === undefined || rawOrder === null || rawOrder === '') return null;
  const num = Number(rawOrder);
  if (!Number.isInteger(num) || num < 0 || num > maxInclusive) {
    throw makeError(400, 'INVALID_ORDER', `Document order must be an integer between 0 and ${maxInclusive}.`);
  }
  return num;
}

function normalizeDenseOrders(docs) {
  const sorted = [...docs].sort((a, b) => a.order - b.order);
  return sorted.map((d, idx) => ({ ...d, order: idx }));
}

function validateRole(roleInput) {
  const role = typeof roleInput === 'string' && roleInput.trim().length > 0 ? roleInput.trim() : 'notes';
  if (!ALLOWED_DOCUMENT_ROLES.has(role)) {
    throw makeError(400, 'INVALID_DOCUMENT_ROLE', `Unsupported document role "${role}".`);
  }
  return role;
}

function validateRelationshipsForDoc(relationships, docId, validDocIds) {
  if (!Array.isArray(relationships)) {
    throw makeError(400, 'INVALID_RELATIONSHIP', 'relationships must be an array.');
  }
  if (relationships.length > MAX_RELATIONSHIPS_PER_DOC) {
    throw makeError(400, 'RELATIONSHIP_LIMIT_EXCEEDED', `Relationships exceed limit of ${MAX_RELATIONSHIPS_PER_DOC}.`);
  }
  const seenIds = new Set();
  return relationships.map((rel, i) => {
    if (!rel || typeof rel !== 'object' || Array.isArray(rel)) {
      throw makeError(400, 'INVALID_RELATIONSHIP', `Relationship at index ${i} must be an object.`);
    }
    const id = typeof rel.id === 'string' && rel.id.trim() ? rel.id.trim() : `rel_${String(i + 1).padStart(4, '0')}`;
    if (seenIds.has(id)) {
      throw makeError(400, 'DUPLICATE_RELATIONSHIP_ID', `Duplicate relationship ID "${id}".`);
    }
    seenIds.add(id);
    if (!ALLOWED_RELATIONSHIP_TYPES.has(rel.type)) {
      throw makeError(400, 'INVALID_RELATIONSHIP', `Unsupported relationship type "${rel.type}".`);
    }
    const targetDocumentId = typeof rel.targetDocumentId === 'string' ? rel.targetDocumentId.trim() : '';
    if (targetDocumentId === docId) {
      throw makeError(400, 'SELF_REFERENCING_RELATIONSHIP', 'A document cannot reference itself.');
    }
    if (!validDocIds.has(targetDocumentId)) {
      throw makeError(400, 'INVALID_RELATIONSHIP_TARGET', `Target document "${targetDocumentId}" does not exist in this pack.`);
    }
    return {
      id,
      type: rel.type,
      targetDocumentId,
      note: typeof rel.note === 'string' ? rel.note.trim() : '',
      source: rel.source === 'user_confirmed' ? 'user_confirmed' : 'user_supplied'
    };
  });
}

function projectBlocksWithRaw(blocks, rawBuffer, offset = 0, limit = 200) {
  const safeOffset = Math.max(0, Number.isInteger(offset) ? offset : 0);
  const safeLimit = Math.max(1, Math.min(500, Number.isInteger(limit) ? limit : 200));
  const slice = blocks.slice(safeOffset, safeOffset + safeLimit).map((b) => ({
    ...b,
    rawText: rawBuffer.subarray(b.byteStart, b.byteEnd).toString('utf8')
  }));
  return {
    blocks: slice,
    pagination: {
      offset: safeOffset,
      limit: safeLimit,
      total: blocks.length,
      hasMore: safeOffset + safeLimit < blocks.length
    }
  };
}

export class NarrativeService {
  constructor(store, options = {}) {
    this.store = store;
    this.maxPackTotalBytes = options.maxPackTotalBytes ?? MAX_PACK_TOTAL_BYTES;
  }

  async ensureFirstRunSeed() {
    const state = await this.store.readState();
    if (state.sampleSeeded) return;

    const existing = await this.store.listPacks();
    if (existing.packs.length === 0 && existing.corruptPacks.length === 0) {
      const normalized = normalizeAndValidatePack(SAMPLE_NARRATIVE_PACK, {
        sourceFormat: 'json',
        filename: 'the-lantern-quay.json'
      });
      if (normalized.valid && normalized.pack) {
        await this.store.savePack(normalized.pack);
        await this.store.writeState({
          activePackId: normalized.pack.id,
          sampleSeeded: true
        });
        return;
      }
    }

    await this.store.writeState({ sampleSeeded: true });
  }

  async parseAndValidateImport(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw makeError(400, 'INVALID_INPUT', 'Import request must be a JSON object.');
    }

    const format = typeof input.format === 'string' ? input.format.trim().toLowerCase() : '';
    if (!SUPPORTED_FORMATS.has(format)) {
      throw makeError(400, 'UNSUPPORTED_FORMAT', 'Import format must be "json" or "markdown".');
    }

    const filename = input.filename !== undefined && input.filename !== null
      ? sanitizeSourceFilename(input.filename)
      : null;

    const decoded = decodeUtf8Import(input);
    if (decoded.error) {
      throw makeError(decoded.error.statusCode, decoded.error.code, decoded.error.message);
    }

    if (decoded.text.trim().length === 0) {
      throw makeError(400, 'EMPTY_IMPORT', 'Import content cannot be empty.');
    }

    let rawDraft;
    let parserWarnings = [];
    let ignoredContent = [];

    if (format === 'json') {
      try {
        rawDraft = JSON.parse(decoded.text);
      } catch {
        return {
          valid: false,
          pack: null,
          errors: [{ field: 'content', code: 'MALFORMED_JSON', message: 'Import file contains malformed JSON.' }],
          warnings: [],
          ignoredContent: [],
          duplicate: false,
          existingPackTitle: null,
          bytes: decoded.bytes,
          format
        };
      }
    } else {
      const parsed = parseMarkdownNarrative(decoded.text);
      rawDraft = parsed.draft;
      parserWarnings = parsed.parserWarnings;
      ignoredContent = parsed.ignoredContent;
    }

    const overrideId = typeof input.overrideId === 'string' && input.overrideId.trim().length > 0
      ? input.overrideId.trim()
      : null;

    const normalized = normalizeAndValidatePack(rawDraft, {
      sourceFormat: format,
      filename,
      overrideId,
      parserWarnings,
      ignoredContent
    });

    let duplicate = false;
    let existingPackTitle = null;
    if (normalized.valid && normalized.pack) {
      const existing = await this.store.getPack(normalized.pack.id);
      if (existing.found) {
        duplicate = true;
        existingPackTitle = existing.valid && existing.pack
          ? existing.pack.metadata.title
          : '(corrupt existing pack)';
      }
    }

    return {
      valid: normalized.valid,
      pack: normalized.pack,
      errors: normalized.errors,
      warnings: normalized.warnings,
      ignoredContent: normalized.ignoredContent,
      duplicate,
      existingPackTitle,
      bytes: decoded.bytes,
      format
    };
  }

  async previewImport(input) {
    return this.parseAndValidateImport(input);
  }

  async confirmImport(input) {
    if (!input || input.confirmed !== true) {
      throw makeError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation (confirmed: true) is required to store an imported pack.');
    }

    const result = await this.parseAndValidateImport(input);
    if (!result.valid || !result.pack) {
      throw makeError(400, 'INVALID_NARRATIVE_PACK', 'Narrative pack failed validation and was not saved.', {
        errors: result.errors,
        warnings: result.warnings,
        ignoredContent: result.ignoredContent
      });
    }

    const replaceExisting = input.replaceExisting === true;
    return this.store.withPackLock(result.pack.id, async () => {
      const existing = await this.store.getPack(result.pack.id);
      if (existing.found && !replaceExisting) {
        throw makeError(
          409,
          'DUPLICATE_PACK_ID',
          `A narrative pack with ID "${result.pack.id}" already exists. Provide a new ID or confirm replacement explicitly.`,
          { packId: result.pack.id, existingPackTitle: existing.valid ? existing.pack.metadata.title : '(corrupt existing pack)' }
        );
      }

      await this.store.savePack(result.pack);
      const state = await this.store.readState();
      return {
        pack: result.pack,
        summary: summarizePack(result.pack, state.activePackId),
        warnings: result.warnings,
        ignoredContent: result.ignoredContent,
        replaced: existing.found && replaceExisting,
        activePackId: state.activePackId
      };
    });
  }

  // --- Architecture v3.1 Flexible Raw Document Import & Management ---

  async previewDocumentImport({ packId, rawBuffer, text, format, filename, title, role, order, docId }) {
    if (text.trim().length === 0) {
      throw makeError(400, 'EMPTY_IMPORT', 'Document content cannot be empty or whitespace-only.');
    }

    const safeFilename = filename ? sanitizeSourceFilename(filename) : null;
    const validatedRole = validateRole(role);
    const parsed = parseDocumentRaw(rawBuffer, {
      sourceFormat: format,
      filename: safeFilename,
      title: title || null
    });

    const candidateId = docId ? String(docId).trim().toLowerCase() : slugify(parsed.title, 'document');
    if (!DOC_ID_RE.test(candidateId)) {
      throw makeError(400, 'INVALID_DOCUMENT_ID', 'Document ID must be 2–64 chars using lowercase letters, numbers, hyphens, or underscores.');
    }

    const packRes = await this.store.getPack(packId);
    if (!packRes.found) {
      throw makeError(404, 'PACK_NOT_FOUND', `Narrative pack "${packId}" was not found.`);
    }
    if (!packRes.valid || !packRes.pack) {
      throw makeError(422, 'CORRUPT_PACK', packRes.error || `Narrative pack "${packId}" is unreadable.`);
    }

    const existingDocs = packRes.pack.documents || [];
    const existingDoc = existingDocs.find((d) => d.id === candidateId) || null;
    const duplicate = Boolean(existingDoc);
    const requestedOrder = validateOrderInput(order, duplicate ? Math.max(0, existingDocs.length - 1) : existingDocs.length);
    const projectedOtherBytes = existingDocs
      .filter((d) => d.id !== candidateId)
      .reduce((acc, d) => acc + d.rawStorage.byteLength, 0);
    const exceedsPackBudget = projectedOtherBytes + parsed.byteLength > this.maxPackTotalBytes;

    const previewBlocks = projectBlocksWithRaw(parsed.blocks, rawBuffer, 0, 200);

    return {
      packId,
      documentId: candidateId,
      title: parsed.title,
      titleSource: parsed.titleSource,
      role: validatedRole,
      roleAuthority: ROLE_AUTHORITY,
      order: requestedOrder ?? (existingDoc ? existingDoc.order : existingDocs.length),
      sourceFormat: parsed.sourceFormat,
      filename: safeFilename,
      encoding: parsed.encoding,
      hasBom: parsed.hasBom,
      hasTrailingNewline: parsed.hasTrailingNewline,
      byteLength: parsed.byteLength,
      sha256: parsed.sha256,
      lineCount: parsed.lineCount,
      duplicate,
      existingRevision: existingDoc?.rawStorage?.revision || null,
      exceedsPackBudget,
      sections: parsed.sections,
      headingCandidates: parsed.headingCandidates,
      ambiguities: parsed.ambiguities,
      warnings: parsed.warnings,
      counts: {
        blocks: parsed.blocks.length,
        sections: parsed.sections.length,
        headingCandidates: parsed.headingCandidates.length,
        ambiguities: parsed.ambiguities.length,
        warnings: parsed.warnings.length
      },
      blocks: previewBlocks.blocks,
      pagination: previewBlocks.pagination
    };
  }

  async confirmDocumentImport({
    packId,
    rawBuffer,
    text,
    format,
    expectedSha256,
    filename,
    title,
    role,
    order,
    docId,
    replaceExisting = false,
    promotedBlockIds = [],
    relationships = null
  }) {
    // MANDATORY hash validation BEFORE acquiring pack lock or mutating storage!
    const verifiedSha256 = verifyExpectedSha256(expectedSha256, rawBuffer);

    if (text.trim().length === 0) {
      throw makeError(400, 'EMPTY_IMPORT', 'Document content cannot be empty or whitespace-only.');
    }

    const safeFilename = filename ? sanitizeSourceFilename(filename) : null;
    const validatedRole = validateRole(role);
    const parsed = parseDocumentRaw(rawBuffer, {
      sourceFormat: format,
      filename: safeFilename,
      title: title || null,
      promotedBlockIds
    });

    const candidateId = docId ? String(docId).trim().toLowerCase() : slugify(parsed.title, 'document');
    if (!DOC_ID_RE.test(candidateId)) {
      throw makeError(400, 'INVALID_DOCUMENT_ID', 'Document ID must be 2–64 chars using lowercase letters, numbers, hyphens, or underscores.');
    }

    return this.store.withPackLock(packId, async () => {
      const packRes = await this.store.getPack(packId);
      if (!packRes.found) {
        throw makeError(404, 'PACK_NOT_FOUND', `Narrative pack "${packId}" was not found.`);
      }
      if (!packRes.valid || !packRes.pack) {
        throw makeError(422, 'CORRUPT_PACK', packRes.error || `Narrative pack "${packId}" is unreadable.`);
      }

      const pack = packRes.pack;
      const existingDocs = Array.isArray(pack.documents) ? pack.documents : [];
      const existingDoc = existingDocs.find((d) => d.id === candidateId) || null;

      if (existingDoc && !replaceExisting) {
        throw makeError(
          409,
          'DUPLICATE_DOCUMENT_ID',
          `Document "${candidateId}" already exists in pack "${packId}". Confirm replacement explicitly or choose a different ID.`,
          { documentId: candidateId }
        );
      }

      const otherDocs = existingDocs.filter((d) => d.id !== candidateId);
      const otherBytes = otherDocs.reduce((sum, d) => sum + d.rawStorage.byteLength, 0);
      if (otherBytes + rawBuffer.byteLength > this.maxPackTotalBytes) {
        throw makeError(
          413,
          'PACK_TOTAL_TOO_LARGE',
          `Adding this document (${rawBuffer.byteLength} bytes) exceeds pack total limit of ${this.maxPackTotalBytes} bytes.`
        );
      }

      // Compute unique dense ordering 0..n-1
      const targetDocs = [...otherDocs];
      const requestedOrder = validateOrderInput(order, targetDocs.length);
      const insertOrder = requestedOrder !== null
        ? requestedOrder
        : existingDoc
          ? Math.min(existingDoc.order, targetDocs.length)
          : targetDocs.length;

      const validIds = new Set([...targetDocs.map((d) => d.id), candidateId]);
      const finalRelationships = relationships !== null
        ? validateRelationshipsForDoc(relationships, candidateId, validIds)
        : existingDoc
          ? existingDoc.relationships || []
          : [];

      const nextRevision = await this.store.computeNextRevision(packId, candidateId, existingDoc);

      const commitResult = await this.store.commitDocumentWithSidecar({
        packId,
        docId: candidateId,
        rawBuffer,
        sha256: verifiedSha256,
        nextRevision,
        supersededFilename: existingDoc?.rawStorage?.filename || null,
        buildNextPack: (rawStorage) => {
          const docRecord = {
            id: candidateId,
            title: parsed.title,
            titleSource: parsed.titleSource,
            role: validatedRole,
            order: insertOrder,
            sourceFormat: parsed.sourceFormat,
            filename: safeFilename,
            encoding: parsed.encoding,
            hasBom: parsed.hasBom,
            hasTrailingNewline: parsed.hasTrailingNewline,
            rawStorage,
            blocks: parsed.blocks,
            sections: parsed.sections,
            headingCandidates: parsed.headingCandidates,
            relationships: finalRelationships,
            ambiguities: parsed.ambiguities,
            warnings: parsed.warnings,
            committedAt: new Date().toISOString()
          };

          const orderedExisting = normalizeDenseOrders(targetDocs);
          orderedExisting.splice(insertOrder, 0, docRecord);
          const denseDocs = orderedExisting.map((d, idx) => ({ ...d, order: idx }));

          const nextPack = {
            ...pack,
            schemaVersion: CURRENT_SCHEMA_VERSION,
            documents: denseDocs
          };

          const metaBytes = Buffer.byteLength(JSON.stringify(nextPack), 'utf8');
          if (metaBytes > MAX_METADATA_BYTES) {
            throw makeError(
              413,
              'METADATA_TOO_LARGE',
              `Serialized pack metadata (${metaBytes} bytes) exceeds limit of ${MAX_METADATA_BYTES} bytes.`
            );
          }
          return nextPack;
        }
      });

      const savedDoc = commitResult.pack.documents.find((d) => d.id === candidateId);
      return {
        document: summarizeDocument(savedDoc),
        commitOutcome: commitResult.commitOutcome,
        replaced: Boolean(existingDoc),
        documents: commitResult.pack.documents.map(summarizeDocument)
      };
    });
  }

  async getDocument(packId, docId, { offset = 0, limit = 200, includeRaw = false } = {}) {
    return this.store.withDocumentReadLease(packId, docId, ({ doc, rawBuffer }) => {
      const paged = projectBlocksWithRaw(doc.blocks, rawBuffer, offset, limit);
      const response = {
        document: {
          ...summarizeDocument(doc),
          sections: doc.sections,
          headingCandidates: doc.headingCandidates,
          ambiguities: doc.ambiguities,
          warnings: doc.warnings,
          blocks: paged.blocks,
          pagination: paged.pagination
        }
      };
      if (includeRaw) {
        response.rawContent = rawBuffer.toString('utf8');
      }
      return response;
    });
  }

  async getDocumentRaw(packId, docId) {
    return this.store.withDocumentReadLease(packId, docId, ({ doc, rawBuffer }) => ({
      filename: doc.filename || `${doc.id}.${doc.sourceFormat === 'markdown' ? 'md' : 'txt'}`,
      contentType: doc.sourceFormat === 'markdown' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8',
      sha256: doc.rawStorage.sha256,
      rawBuffer
    }));
  }

  async updateDocument(packId, docId, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw makeError(400, 'INVALID_INPUT', 'Patch payload must be a JSON object.');
    }

    return this.store.withPackLock(packId, async () => {
      const packRes = await this.store.getPack(packId);
      if (!packRes.found) throw makeError(404, 'PACK_NOT_FOUND', `Narrative pack "${packId}" was not found.`);
      if (!packRes.valid || !packRes.pack) throw makeError(422, 'CORRUPT_PACK', packRes.error || 'Pack unreadable.');

      const pack = packRes.pack;
      const docs = [...(pack.documents || [])].sort((a, b) => a.order - b.order);
      const idx = docs.findIndex((d) => d.id === docId);
      if (idx === -1) throw makeError(404, 'DOCUMENT_NOT_FOUND', `Document "${docId}" was not found.`);

      const current = { ...docs[idx] };
      if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
        const cleanTitle = typeof patch.title === 'string' ? patch.title.trim() : '';
        if (!cleanTitle) throw makeError(400, 'INVALID_TITLE', 'Document title cannot be empty.');
        current.title = cleanTitle;
        current.titleSource = 'explicit';
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'role')) {
        current.role = validateRole(patch.role);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'relationships')) {
        const validIds = new Set(docs.map((d) => d.id));
        current.relationships = validateRelationshipsForDoc(patch.relationships, docId, validIds);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'promotedBlockIds')) {
        if (!Array.isArray(patch.promotedBlockIds)) {
          throw makeError(400, 'INVALID_INPUT', 'promotedBlockIds must be an array of block IDs.');
        }
        const promotedSet = new Set(patch.promotedBlockIds.map(String));
        const candidateIds = new Set((current.headingCandidates || []).map((c) => c.blockId));
        for (const bid of promotedSet) {
          if (!candidateIds.has(bid)) {
            throw makeError(400, 'INVALID_CANDIDATE_ID', `Block "${bid}" is not a heading candidate in this document.`);
          }
        }
        current.headingCandidates = (current.headingCandidates || []).map((c) => ({
          ...c,
          status: promotedSet.has(c.blockId) ? 'promoted' : 'pending_review'
        }));
        current.sections = buildSectionIndex(current.blocks, promotedSet);
      }

      docs.splice(idx, 1);
      const targetOrder = Object.prototype.hasOwnProperty.call(patch, 'order')
        ? validateOrderInput(patch.order, docs.length)
        : idx;
      docs.splice(targetOrder, 0, current);
      const denseDocs = docs.map((d, order) => ({ ...d, order }));

      const nextPack = {
        ...pack,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        documents: denseDocs
      };
      await this.store.savePack(nextPack);

      const updatedDoc = denseDocs.find((d) => d.id === docId);
      return {
        document: summarizeDocument(updatedDoc),
        documents: denseDocs.map(summarizeDocument)
      };
    });
  }

  async deleteDocument(packId, docId, { confirmed } = {}) {
    if (confirmed !== true) {
      throw makeError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation is required to delete a document.');
    }

    return this.store.withPackLock(packId, async () => {
      const packRes = await this.store.getPack(packId);
      if (!packRes.found) throw makeError(404, 'PACK_NOT_FOUND', `Narrative pack "${packId}" was not found.`);
      if (!packRes.valid || !packRes.pack) throw makeError(422, 'CORRUPT_PACK', packRes.error || 'Pack unreadable.');

      const pack = packRes.pack;
      const docs = [...(pack.documents || [])].sort((a, b) => a.order - b.order);
      const idx = docs.findIndex((d) => d.id === docId);
      if (idx === -1) throw makeError(404, 'DOCUMENT_NOT_FOUND', `Document "${docId}" was not found.`);

      const removedDoc = docs[idx];
      const remaining = docs.filter((d) => d.id !== docId);
      const removedRelationships = [];

      const cleanedDocs = remaining.map((d, order) => {
        const origRels = Array.isArray(d.relationships) ? d.relationships : [];
        const kept = [];
        for (const rel of origRels) {
          if (rel.targetDocumentId === docId) {
            removedRelationships.push({ sourceDocumentId: d.id, relationshipId: rel.id, targetDocumentId: docId });
          } else {
            kept.push(rel);
          }
        }
        return { ...d, order, relationships: kept };
      });

      const nextPack = {
        ...pack,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        documents: cleanedDocs
      };
      await this.store.savePack(nextPack);

      // Defer unlink until active readers drain AND 5-min grace period elapses
      this.store.markSidecarRetired(packId, removedDoc.rawStorage.filename);

      return {
        deletedDocumentId: docId,
        removedRelationships,
        documents: cleanedDocs.map(summarizeDocument)
      };
    });
  }

  async list() {
    const state = await this.store.readState();
    const { packs, corruptPacks } = await this.store.listPacks();

    let activePackId = state.activePackId;
    let activePackWarning = null;
    if (activePackId && !packs.some((p) => p.id === activePackId)) {
      activePackWarning = `Previously selected active pack "${activePackId}" is missing or unreadable.`;
      activePackId = null;
    }

    return {
      activePackId,
      activePackWarning,
      packs: packs.map((pack) => summarizePack(pack, activePackId)),
      corruptPacks
    };
  }

  async get(packId) {
    const result = await this.store.getPack(packId);
    if (!result.found) {
      throw makeError(404, 'PACK_NOT_FOUND', `Narrative pack "${packId}" was not found.`);
    }
    if (!result.valid || !result.pack) {
      throw makeError(422, 'CORRUPT_PACK', result.error || `Narrative pack "${packId}" is unreadable.`);
    }
    const state = await this.store.readState();
    const packCopy = {
      ...result.pack,
      documents: (result.pack.documents || []).map(summarizeDocument)
    };
    return {
      pack: packCopy,
      active: result.pack.id === state.activePackId
    };
  }

  async selectActive(packId) {
    const result = await this.store.getPack(packId);
    if (!result.found) {
      throw makeError(404, 'PACK_NOT_FOUND', `Narrative pack "${packId}" was not found.`);
    }
    if (!result.valid || !result.pack) {
      throw makeError(422, 'CORRUPT_PACK', `Cannot activate unreadable pack "${packId}".`);
    }
    const state = await this.store.writeState({ activePackId: result.pack.id });
    return {
      activePackId: state.activePackId,
      pack: summarizePack(result.pack, state.activePackId)
    };
  }

  async deletePack(packId, { confirmed } = {}) {
    if (confirmed !== true) {
      throw makeError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation is required to delete a narrative pack.');
    }

    const state = await this.store.readState();
    const deleted = await this.store.deletePack(packId);
    if (!deleted) {
      throw makeError(404, 'PACK_NOT_FOUND', `Narrative pack "${packId}" was not found.`);
    }

    let activePackId = state.activePackId;
    let wasActive = false;
    if (state.activePackId === packId) {
      wasActive = true;
      const updated = await this.store.writeState({ activePackId: null });
      activePackId = updated.activePackId;
    }

    return {
      deletedId: packId,
      wasActive,
      activePackId
    };
  }
}
