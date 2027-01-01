import crypto from 'node:crypto';

/**
 * Lossless, zero-dependency Narrative Document Parser (Architecture v3.1).
 *
 * Guarantees:
 * - Byte offsets are computed directly on the original raw UTF-8 Buffer BEFORE
 *   any plainText normalization.
 * - Blocks form an exact, gap-free, non-overlapping partition covering [0, byteLength).
 * - Never drops preamble, loose lines, or unrecognized content.
 * - Distinguishes certain syntax (ATX headings) from ambiguous candidates
 *   (standalone bold lines, numbered outlines) — never silently promotes candidates.
 * - Does NOT persist duplicated rawText inside block metadata.
 */

export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024; // 2 MiB raw UTF-8
export const MAX_BLOCKS_PER_DOC = 20000;
export const MAX_SECTIONS_PER_DOC = 2000;
export const MAX_AMBIGUITIES_PER_DOC = 2000;

const ESCAPED_PUNCT_RE = /\\([.*\-()#_\[\]\\+!:>])/g;
const INLINE_FORMAT_RE = /(\*\*[^*\n]+\*\*|__[^_\n]+__|(?<!\*)\*[^*\n]+\*(?!\*)|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\))/;
const ATX_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;
const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})/;
const THEMATIC_BREAK_RE = /^\s*(?:[-*_]\s*){3,}$/;
const BLOCKQUOTE_RE = /^\s*>\s?/;
const TABLE_LINE_RE = /^\s*\|.+\|\s*$/;
const BULLET_LIST_RE = /^([ \t]*)([-*+•◦▪‣–])\s+/;
const MULTI_NUM_OUTLINE_RE = /^([ \t]*)(\d+(?:\\?\.\d+)+)\\?\.?\s+(.*)$/;
const SINGLE_NUM_RE = /^([ \t]*)(\d+)\\?([.)])\s+(.*)$/;
const ALPHA_ROMAN_OUTLINE_RE = /^([ \t]*)([A-Z]|[IVX]{1,4})\\?\.\s+(.*)$/;
const STANDALONE_BOLD_RE = /^([ \t]*)(\*\*|__)([^*\n_](?:.*?[^*\n_])?)\2\s*$/;
const UNKNOWN_SYNTAX_RE = /^\s*(?::::|\[\[\[|<<<|[╔╗╚╝═║┌┐└┘─│]+)/;
const HTML_SCRIPT_RE = /<\s*(?:script|iframe|object|embed|style|svg|link|meta)\b|\bon[a-z]+\s*=|javascript\s*:/i;
const RAW_HTML_TAG_RE = /<\/?[a-z][a-z0-9-]*(\s[^>]*)?>/i;
const INJECTION_HINT_RE = /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|system)\s+instructions|override\s+system|reveal\s+(?:api\s*key|secret|password)|execute\s+(?:shell|command|javascript))\b/i;

function makeLimitError(code, message) {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = code;
  return err;
}

/**
 * Scan a raw UTF-8 Buffer into exact byte-bounded lines preserving every byte.
 * Because 0x0A and 0x0D never occur inside multi-byte UTF-8 sequences, all
 * line boundaries are guaranteed to be valid UTF-8 code-point boundaries.
 * @param {Buffer} buf
 */
export function scanRawLines(buf) {
  const lines = [];
  const len = buf.byteLength;
  if (len === 0) return lines;

  let start = 0;
  let lineNumber = 1;
  let i = 0;

  while (i < len) {
    const byte = buf[i];
    if (byte === 0x0d) {
      const isCrlf = i + 1 < len && buf[i + 1] === 0x0a;
      const end = isCrlf ? i + 2 : i + 1;
      lines.push({
        lineNumber,
        byteStart: start,
        contentEnd: i,
        byteEnd: end,
        lineEnding: isCrlf ? 'crlf' : 'cr'
      });
      lineNumber += 1;
      start = end;
      i = end;
    } else if (byte === 0x0a) {
      const end = i + 1;
      lines.push({
        lineNumber,
        byteStart: start,
        contentEnd: i,
        byteEnd: end,
        lineEnding: 'lf'
      });
      lineNumber += 1;
      start = end;
      i = end;
    } else {
      i += 1;
    }
  }

  if (start < len) {
    lines.push({
      lineNumber,
      byteStart: start,
      contentEnd: len,
      byteEnd: len,
      lineEnding: 'none'
    });
  }

  return lines;
}

/**
 * Check whether an offset is on a valid UTF-8 code-point boundary.
 * @param {Buffer} buf
 * @param {number} offset
 */
export function isUtf8Boundary(buf, offset) {
  if (offset === 0 || offset === buf.byteLength) return true;
  if (offset < 0 || offset > buf.byteLength) return false;
  return (buf[offset] & 0xc0) !== 0x80;
}

function measureIndent(prefix) {
  let cols = 0;
  let hasTabs = false;
  let hasSpaces = false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i] === '\t') {
      cols += 4;
      hasTabs = true;
    } else {
      cols += 1;
      hasSpaces = true;
    }
  }
  return { indentSpaces: cols, depth: Math.floor(cols / 2), mixed: hasTabs && hasSpaces };
}

function hasMixedTerminators(lineEntries) {
  const seen = new Set();
  for (const entry of lineEntries) {
    if (entry.lineEnding !== 'none') seen.add(entry.lineEnding);
    if (seen.size > 1) return true;
  }
  return false;
}

function stripLeadingMarkerForDisplay(lineText, marker) {
  if (!marker) return lineText;
  if (lineText.startsWith(marker)) {
    return lineText.slice(marker.length).replace(/^[ \t]+/, '');
  }
  const trimmed = lineText.replace(/^[ \t]+/, '');
  if (trimmed.startsWith(marker)) {
    return trimmed.slice(marker.length).replace(/^[ \t]+/, '');
  }
  return lineText;
}

/**
 * Derive normalized plainText strictly for display/search. Never modifies raw bytes.
 * @param {Buffer} rawSlice
 * @param {{ isFirstBlock?: boolean, marker?: string | null, stripBoldWrap?: boolean }} [opts]
 */
export function derivePlainText(rawSlice, opts = {}) {
  let text = rawSlice.toString('utf8');
  let hasBomPrefix = false;
  if (opts.isFirstBlock && text.startsWith('\uFEFF')) {
    text = text.slice(1);
    hasBomPrefix = true;
  }

  // Normalize line endings and disallow control chars (keep \t and \n)
  text = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .normalize('NFC');

  let hasEscapedPunctuation = false;
  text = text.replace(ESCAPED_PUNCT_RE, (_m, ch) => {
    hasEscapedPunctuation = true;
    return ch;
  });

  const lines = text.split('\n');
  if (lines.length > 0 && opts.marker && !opts.stripBoldWrap) {
    lines[0] = stripLeadingMarkerForDisplay(lines[0], opts.marker);
  }
  let result = lines.map((l) => l.replace(/[ \t]+$/g, '')).join('\n').replace(/\n$/, '');
  if (opts.stripBoldWrap) {
    const trimmed = result.trim();
    if (
      (trimmed.startsWith('**') && trimmed.endsWith('**')) ||
      (trimmed.startsWith('__') && trimmed.endsWith('__'))
    ) {
      result = trimmed.slice(2, -2).trim();
    }
  }

  const hasInlineFormatting = INLINE_FORMAT_RE.test(result);
  return {
    plainText: result,
    hasBomPrefix,
    hasEscapedPunctuation,
    hasInlineFormatting
  };
}

function makeSnippet(text, maxLen = 120) {
  const clean = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, ' ').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function classifySingleLine(contentText) {
  const noBom = contentText.startsWith('\uFEFF') ? contentText.slice(1) : contentText;
  if (noBom.trim().length === 0) return { kind: 'blank' };

  const fenceMatch = FENCE_OPEN_RE.exec(noBom);
  if (fenceMatch) {
    return { kind: 'fence_open', fenceChar: fenceMatch[2][0], fenceLen: fenceMatch[2].length, marker: fenceMatch[2] };
  }

  const atx = ATX_HEADING_RE.exec(noBom);
  if (atx) {
    return { kind: 'atx_heading', depth: atx[1].length, marker: atx[1], title: atx[2].trim() };
  }

  if (THEMATIC_BREAK_RE.test(noBom)) {
    return { kind: 'thematic_break', marker: noBom.trim() };
  }

  if (TABLE_LINE_RE.test(noBom)) {
    return { kind: 'table', marker: '|' };
  }

  if (BLOCKQUOTE_RE.test(noBom)) {
    return { kind: 'blockquote', marker: '>' };
  }

  const bold = STANDALONE_BOLD_RE.exec(noBom);
  if (bold) {
    const indent = measureIndent(bold[1]);
    return {
      kind: 'standalone_bold',
      marker: bold[2],
      title: bold[3].trim(),
      indentSpaces: indent.indentSpaces,
      depth: indent.depth,
      mixedIndent: indent.mixed
    };
  }

  const bullet = BULLET_LIST_RE.exec(noBom);
  if (bullet) {
    const indent = measureIndent(bullet[1]);
    return {
      kind: 'bullet_item',
      marker: bullet[2],
      indentSpaces: indent.indentSpaces,
      depth: indent.depth,
      mixedIndent: indent.mixed
    };
  }

  const multiNum = MULTI_NUM_OUTLINE_RE.exec(noBom);
  if (multiNum) {
    const indent = measureIndent(multiNum[1]);
    const rawMarker = multiNum[2];
    const normalizedMarker = rawMarker.replace(/\\/g, '');
    const depth = normalizedMarker.split('.').length;
    const textBody = multiNum[3].trim();
    const looksLikeProse = textBody.length > 100 || /[.!?]$/.test(textBody);
    return {
      kind: 'multi_num',
      marker: rawMarker,
      normalizedMarker,
      depth,
      indentSpaces: indent.indentSpaces,
      mixedIndent: indent.mixed,
      looksLikeProse,
      hasEscapedMarker: rawMarker.includes('\\'),
      title: textBody
    };
  }

  const singleNum = SINGLE_NUM_RE.exec(noBom);
  if (singleNum) {
    const indent = measureIndent(singleNum[1]);
    const rawMarker = `${singleNum[2]}${noBom.slice(singleNum[1].length + singleNum[2].length, singleNum[1].length + singleNum[2].length + (noBom.includes('\\.') || noBom.includes('\\)') ? 2 : 1))}`;
    const textBody = singleNum[4].trim();
    const hasEscapedMarker = rawMarker.includes('\\');
    return {
      kind: 'single_num',
      marker: rawMarker.trim(),
      num: Number.parseInt(singleNum[2], 10),
      depth: indent.depth,
      indentSpaces: indent.indentSpaces,
      mixedIndent: indent.mixed,
      title: textBody,
      hasEscapedMarker
    };
  }

  const alphaRoman = ALPHA_ROMAN_OUTLINE_RE.exec(noBom);
  if (alphaRoman && alphaRoman[3].trim().length <= 80 && !/[.!?]$/.test(alphaRoman[3].trim())) {
    const indent = measureIndent(alphaRoman[1]);
    return {
      kind: 'alpha_outline',
      marker: `${alphaRoman[2]}.`,
      depth: indent.depth + 1,
      indentSpaces: indent.indentSpaces,
      mixedIndent: indent.mixed,
      title: alphaRoman[3].trim(),
      hasEscapedMarker: noBom.includes('\\.')
    };
  }

  if (UNKNOWN_SYNTAX_RE.test(noBom)) {
    return { kind: 'unknown' };
  }

  return { kind: 'text' };
}

/**
 * Verify all Architecture v3.1 canonical block partition invariants.
 * @param {Buffer} buf
 * @param {Array<Record<string, any>>} blocks
 */
export function verifyBlockPartition(buf, blocks) {
  const errors = [];
  const total = buf.byteLength;

  if (total === 0) {
    if (blocks.length !== 0) {
      errors.push('Empty document must have zero blocks.');
    }
    return { valid: errors.length === 0, errors };
  }

  if (blocks.length === 0) {
    errors.push('Non-empty document must have at least one block.');
    return { valid: false, errors };
  }

  if (blocks[0].byteStart !== 0) {
    errors.push(`First block must start at byte 0, got ${blocks[0].byteStart}.`);
  }

  const slices = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (blk.order !== i) {
      errors.push(`Block at index ${i} has invalid order ${blk.order}.`);
    }
    if (!Number.isInteger(blk.byteStart) || !Number.isInteger(blk.byteEnd)) {
      errors.push(`Block ${i} has non-integer byte offsets.`);
      break;
    }
    if (blk.byteStart >= blk.byteEnd) {
      errors.push(`Block ${i} must satisfy byteStart < byteEnd (${blk.byteStart} >= ${blk.byteEnd}).`);
    }
    if (i > 0 && blk.byteStart !== blocks[i - 1].byteEnd) {
      errors.push(`Gap or overlap between block ${i - 1} (end ${blocks[i - 1].byteEnd}) and block ${i} (start ${blk.byteStart}).`);
    }
    if (!isUtf8Boundary(buf, blk.byteStart) || !isUtf8Boundary(buf, blk.byteEnd)) {
      errors.push(`Block ${i} splits a multi-byte UTF-8 code point.`);
    }
    if (blk.byteStart < 0 || blk.byteEnd > total) {
      errors.push(`Block ${i} offsets out of bounds [0, ${total}].`);
      break;
    }
    slices.push(buf.subarray(blk.byteStart, blk.byteEnd));
  }

  if (blocks[blocks.length - 1].byteEnd !== total) {
    errors.push(`Final block must end at ${total}, got ${blocks[blocks.length - 1].byteEnd}.`);
  }

  if (errors.length === 0) {
    const reconstructed = Buffer.concat(slices);
    if (!reconstructed.equals(buf)) {
      errors.push('Concatenated raw block slices do not match original buffer byte-for-byte.');
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Build compact section index from canonical blocks (NO sections[].blockIds).
 * Only ATX headings and explicitly promoted heading_candidate blocks open sections.
 * @param {Array<Record<string, any>>} blocks
 * @param {Set<string> | string[]} [promotedBlockIds]
 */
export function buildSectionIndex(blocks, promotedBlockIds = new Set()) {
  const promotedSet = promotedBlockIds instanceof Set ? promotedBlockIds : new Set(promotedBlockIds);
  const openers = [];

  for (const blk of blocks) {
    const isConfirmedHeading = blk.type === 'heading';
    const isPromoted = blk.type === 'heading_candidate' && promotedSet.has(blk.id);
    if (!isConfirmedHeading && !isPromoted) continue;

    const depth = Math.max(1, Math.min(6, Number.isInteger(blk.syntax?.depth) && blk.syntax.depth > 0 ? blk.syntax.depth : 1));
    openers.push({
      block: blk,
      depth,
      title: (blk.plainText || '').replace(/\n+/g, ' ').trim() || `Section ${openers.length + 1}`,
      marker: blk.syntax?.marker || null
    });
  }

  if (openers.length > MAX_SECTIONS_PER_DOC) {
    throw makeLimitError(
      'SECTION_LIMIT_EXCEEDED',
      `Document contains ${openers.length} sections, exceeding limit of ${MAX_SECTIONS_PER_DOC}.`
    );
  }

  const sections = [];
  const stack = []; // active ancestor sections by ascending depth

  for (let i = 0; i < openers.length; i += 1) {
    const op = openers[i];
    const startOrder = op.block.order;

    // Terminate at next section with depth <= current depth, or EOF
    let endOrder = blocks.length - 1;
    for (let j = i + 1; j < openers.length; j += 1) {
      if (openers[j].depth <= op.depth) {
        endOrder = openers[j].block.order - 1;
        break;
      }
    }

    while (stack.length > 0 && stack[stack.length - 1].depth >= op.depth) {
      stack.pop();
    }
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    const path = parent ? [...parent.path, op.title] : [op.title];

    // Direct blocks start at headingBlock and stop before the next section opener (of any depth)
    const nextAnyOrder = i + 1 < openers.length ? openers[i + 1].block.order : blocks.length;
    const directEndOrder = Math.min(endOrder, nextAnyOrder - 1);
    const directBlockIds = [];
    for (let ord = startOrder; ord <= directEndOrder; ord += 1) {
      directBlockIds.push(blocks[ord].id);
    }

    const section = {
      id: `sec_${String(i).padStart(4, '0')}`,
      parentId: parent ? parent.id : null,
      depth: op.depth,
      order: i,
      title: op.title,
      marker: op.marker,
      path,
      headingBlockId: op.block.id,
      directBlockIds,
      blockRange: { startOrder, endOrder },
      lineStart: blocks[startOrder].lineStart,
      lineEnd: blocks[endOrder].lineEnd,
      status: 'confirmed'
    };

    sections.push(section);
    stack.push(section);
  }

  return sections;
}

/**
 * Parse raw UTF-8 document bytes into lossless canonical blocks, compact sections,
 * heading candidates, ambiguities, warnings, and exact SHA-256 metadata.
 *
 * @param {Buffer} rawBuffer
 * @param {{
 *   sourceFormat: 'markdown' | 'plaintext',
 *   filename?: string | null,
 *   title?: string | null,
 *   promotedBlockIds?: string[] | Set<string>
 * }} options
 */
export function parseDocumentRaw(rawBuffer, options) {
  if (!Buffer.isBuffer(rawBuffer)) {
    throw new TypeError('parseDocumentRaw expects a raw UTF-8 Buffer.');
  }
  const sourceFormat = options.sourceFormat === 'markdown' ? 'markdown' : 'plaintext';
  const sha256 = crypto.createHash('sha256').update(rawBuffer).digest('hex');
  const byteLength = rawBuffer.byteLength;
  const hasBom = byteLength >= 3 && rawBuffer[0] === 0xef && rawBuffer[1] === 0xbb && rawBuffer[2] === 0xbf;
  const rawLines = scanRawLines(rawBuffer);
  const hasTrailingNewline = rawLines.length > 0 && rawLines[rawLines.length - 1].lineEnding !== 'none';

  const decodedLines = rawLines.map((entry) => ({
    ...entry,
    content: rawBuffer.subarray(entry.byteStart, entry.contentEnd).toString('utf8')
  }));

  const blocks = [];
  const headingCandidates = [];
  const ambiguities = [];
  const warnings = [];
  const promotedSet = options.promotedBlockIds instanceof Set
    ? options.promotedBlockIds
    : new Set(options.promotedBlockIds || []);

  const addAmbiguity = (entry) => {
    if (ambiguities.length >= MAX_AMBIGUITIES_PER_DOC) {
      throw makeLimitError(
        'AMBIGUITY_LIMIT_EXCEEDED',
        `Document exceeds maximum ambiguity record limit of ${MAX_AMBIGUITIES_PER_DOC}.`
      );
    }
    ambiguities.push(entry);
  };

  if (hasBom) {
    warnings.push('UTF-8 BOM detected at start of file; preserved in raw bytes and stripped from plainText.');
    addAmbiguity({
      blockId: 'blk_0000',
      line: 1,
      code: 'BOM_PRESENT',
      message: 'UTF-8 byte-order mark preserved verbatim in raw sidecar.',
      rawSnippet: '\\uFEFF'
    });
  }

  let seenHeadingOrCandidate = false;
  let idx = 0;

  const pushBlock = ({
    type,
    startIdx,
    endIdx,
    marker = null,
    depth = 0,
    indentSpaces = 0,
    parseStatus = 'recognized',
    confidence = 'high',
    isAmbiguous = false,
    stripBoldWrap = false,
    mixedIndent = false,
    candidateMeta = null
  }) => {
    if (blocks.length >= MAX_BLOCKS_PER_DOC) {
      throw makeLimitError(
        'BLOCK_LIMIT_EXCEEDED',
        `Document exceeds maximum canonical block limit of ${MAX_BLOCKS_PER_DOC}.`
      );
    }
    const order = blocks.length;
    const id = `blk_${String(order).padStart(4, '0')}`;
    const sliceEntries = decodedLines.slice(startIdx, endIdx + 1);
    const byteStart = sliceEntries[0].byteStart;
    const byteEnd = sliceEntries[sliceEntries.length - 1].byteEnd;
    const lineStart = sliceEntries[0].lineNumber;
    const lineEnd = sliceEntries[sliceEntries.length - 1].lineNumber;
    const lineEnding = sliceEntries[sliceEntries.length - 1].lineEnding;
    const hasMixedLineEndings = hasMixedTerminators(sliceEntries);
    const rawSlice = rawBuffer.subarray(byteStart, byteEnd);
    const derived = derivePlainText(rawSlice, {
      isFirstBlock: order === 0,
      marker,
      stripBoldWrap
    });

    const block = {
      id,
      order,
      type,
      byteStart,
      byteEnd,
      lineStart,
      lineEnd,
      plainText: derived.plainText,
      syntax: {
        marker,
        depth,
        indentSpaces,
        lineEnding,
        hasMixedLineEndings,
        hasBomPrefix: derived.hasBomPrefix,
        hasEscapedPunctuation: derived.hasEscapedPunctuation,
        hasInlineFormatting: derived.hasInlineFormatting,
        isAmbiguous
      },
      parseStatus,
      confidence
    };

    blocks.push(block);

    if (derived.hasEscapedPunctuation) {
      addAmbiguity({
        blockId: id,
        line: lineStart,
        code: 'ESCAPED_PUNCTUATION',
        message: 'Backslash-escaped punctuation detected; preserved in raw sidecar and unescaped in plainText.',
        rawSnippet: makeSnippet(rawSlice.toString('utf8'))
      });
    }

    if (mixedIndent) {
      addAmbiguity({
        blockId: id,
        line: lineStart,
        code: 'MIXED_INDENTATION',
        message: 'Mixed tabs and spaces detected in indentation; preserved verbatim in raw sidecar.',
        rawSnippet: makeSnippet(rawSlice.toString('utf8'))
      });
    }

    const rawTextForScan = rawSlice.toString('utf8');
    if (HTML_SCRIPT_RE.test(rawTextForScan)) {
      warnings.push(`Untrusted active HTML/script pattern detected at line ${lineStart}. Stored strictly as plain text.`);
    } else if (RAW_HTML_TAG_RE.test(rawTextForScan)) {
      warnings.push(`Raw HTML markup detected at line ${lineStart}. Stored strictly as plain text.`);
    }
    if (INJECTION_HINT_RE.test(rawTextForScan)) {
      warnings.push(`Prompt-override phrasing detected at line ${lineStart}. Treated strictly as untrusted narrative data.`);
    }

    if (candidateMeta) {
      headingCandidates.push({
        blockId: id,
        line: lineStart,
        detectedAs: candidateMeta.detectedAs,
        confidence: candidateMeta.confidence,
        status: promotedSet.has(id) ? 'promoted' : 'pending_review',
        reason: candidateMeta.reason
      });
      addAmbiguity({
        blockId: id,
        line: lineStart,
        code: candidateMeta.ambiguityCode,
        message: candidateMeta.reason,
        rawSnippet: makeSnippet(rawSlice.toString('utf8'))
      });
    }

    return block;
  };

  while (idx < decodedLines.length) {
    const info = classifySingleLine(decodedLines[idx].content);

    if (info.kind === 'blank') {
      pushBlock({ type: 'blank', startIdx: idx, endIdx: idx, parseStatus: 'recognized', confidence: 'high' });
      idx += 1;
      continue;
    }

    if (info.kind === 'fence_open') {
      const start = idx;
      let end = idx;
      let closed = false;
      idx += 1;
      while (idx < decodedLines.length) {
        const lineContent = decodedLines[idx].content;
        const closeRe = new RegExp(`^\\s*${info.fenceChar}{${info.fenceLen},}\\s*$`);
        end = idx;
        idx += 1;
        if (closeRe.test(lineContent)) {
          closed = true;
          break;
        }
      }
      const blk = pushBlock({
        type: 'code_block',
        startIdx: start,
        endIdx: end,
        marker: info.marker,
        parseStatus: closed ? 'recognized' : 'candidate',
        confidence: closed ? 'high' : 'low',
        isAmbiguous: !closed
      });
      if (!closed) {
        addAmbiguity({
          blockId: blk.id,
          line: blk.lineStart,
          code: 'UNCLOSED_FENCE',
          message: 'Fenced code block reached end of document without closing fence.',
          rawSnippet: makeSnippet(decodedLines[start].content)
        });
      }
      continue;
    }

    if (info.kind === 'atx_heading') {
      seenHeadingOrCandidate = true;
      pushBlock({
        type: 'heading',
        startIdx: idx,
        endIdx: idx,
        marker: info.marker,
        depth: info.depth,
        parseStatus: 'recognized',
        confidence: 'high'
      });
      idx += 1;
      continue;
    }

    if (info.kind === 'thematic_break') {
      pushBlock({ type: 'thematic_break', startIdx: idx, endIdx: idx, marker: info.marker });
      idx += 1;
      continue;
    }

    if (info.kind === 'table') {
      const start = idx;
      let end = idx;
      idx += 1;
      while (idx < decodedLines.length && classifySingleLine(decodedLines[idx].content).kind === 'table') {
        end = idx;
        idx += 1;
      }
      pushBlock({ type: 'table', startIdx: start, endIdx: end, marker: '|' });
      continue;
    }

    if (info.kind === 'blockquote') {
      const start = idx;
      let end = idx;
      idx += 1;
      while (idx < decodedLines.length && classifySingleLine(decodedLines[idx].content).kind === 'blockquote') {
        end = idx;
        idx += 1;
      }
      pushBlock({ type: 'blockquote', startIdx: start, endIdx: end, marker: '>' });
      continue;
    }

    if (info.kind === 'standalone_bold') {
      const prevBlank = idx === 0 || classifySingleLine(decodedLines[idx - 1].content).kind === 'blank';
      const nextBlank = idx + 1 >= decodedLines.length || classifySingleLine(decodedLines[idx + 1].content).kind === 'blank';
      const isolated = prevBlank && nextBlank && info.title.length <= 80;
      const confidence = isolated ? 'medium' : 'low';
      seenHeadingOrCandidate = true;
      pushBlock({
        type: 'heading_candidate',
        startIdx: idx,
        endIdx: idx,
        marker: info.marker,
        depth: Math.max(1, info.depth + 2),
        indentSpaces: info.indentSpaces,
        parseStatus: 'candidate',
        confidence,
        isAmbiguous: true,
        stripBoldWrap: true,
        mixedIndent: info.mixedIndent,
        candidateMeta: {
          detectedAs: 'standalone_bold',
          confidence,
          ambiguityCode: 'AMBIGUOUS_BOLD_HEADING',
          reason: isolated
            ? 'Standalone bold line isolated by blank lines; kept as candidate pending review.'
            : 'Standalone bold line without full blank-line isolation; kept as candidate pending review.'
        }
      });
      idx += 1;
      continue;
    }

    if (info.kind === 'multi_num') {
      if (!info.looksLikeProse) {
        seenHeadingOrCandidate = true;
        pushBlock({
          type: 'heading_candidate',
          startIdx: idx,
          endIdx: idx,
          marker: info.marker,
          depth: Math.min(6, info.depth),
          indentSpaces: info.indentSpaces,
          parseStatus: 'candidate',
          confidence: info.hasEscapedMarker ? 'medium' : 'medium',
          isAmbiguous: true,
          mixedIndent: info.mixedIndent,
          candidateMeta: {
            detectedAs: 'numbered_outline',
            confidence: 'medium',
            ambiguityCode: 'AMBIGUOUS_NUMBERED_HEADING',
            reason: `Numbered outline line "${info.normalizedMarker}" kept as candidate until reviewed.`
          }
        });
        idx += 1;
        continue;
      }
      // Prose-length multi-num stays a list_item (never auto-promoted)
      const start = idx;
      let end = idx;
      idx += 1;
      while (idx < decodedLines.length) {
        const nextLine = decodedLines[idx].content;
        const nextInfo = classifySingleLine(nextLine);
        if (nextInfo.kind === 'text' && /^[ \t]+/.test(nextLine)) {
          end = idx;
          idx += 1;
        } else {
          break;
        }
      }
      pushBlock({
        type: 'list_item',
        startIdx: start,
        endIdx: end,
        marker: info.marker,
        depth: info.depth,
        indentSpaces: info.indentSpaces,
        mixedIndent: info.mixedIndent
      });
      continue;
    }

    if (info.kind === 'bullet_item' || info.kind === 'single_num') {
      const start = idx;
      let end = idx;
      idx += 1;
      // Attach indented continuation text lines belonging to the same list item
      while (idx < decodedLines.length) {
        const nextLine = decodedLines[idx].content;
        const nextInfo = classifySingleLine(nextLine);
        if (nextInfo.kind === 'text' && /^[ \t]+/.test(nextLine)) {
          end = idx;
          idx += 1;
        } else {
          break;
        }
      }

      // Single-level short numbered item isolated between blanks can be a candidate
      const prevBlank = start === 0 || classifySingleLine(decodedLines[start - 1].content).kind === 'blank';
      const nextBlank = end + 1 >= decodedLines.length || classifySingleLine(decodedLines[end + 1].content).kind === 'blank';
      const isAmbiguousNumbered =
        info.kind === 'single_num' &&
        prevBlank &&
        nextBlank &&
        start === end &&
        info.title.length <= 72 &&
        !/[.!?]$/.test(info.title);

      if (isAmbiguousNumbered) {
        seenHeadingOrCandidate = true;
        pushBlock({
          type: 'heading_candidate',
          startIdx: start,
          endIdx: end,
          marker: info.marker,
          depth: 1,
          indentSpaces: info.indentSpaces,
          parseStatus: 'candidate',
          confidence: 'low',
          isAmbiguous: true,
          mixedIndent: info.mixedIndent,
          candidateMeta: {
            detectedAs: 'numbered_outline',
            confidence: 'low',
            ambiguityCode: 'AMBIGUOUS_NUMBERED_HEADING',
            reason: 'Isolated single-level numbered line; may be a list item or section heading.'
          }
        });
      } else {
        pushBlock({
          type: 'list_item',
          startIdx: start,
          endIdx: end,
          marker: info.marker,
          depth: info.depth,
          indentSpaces: info.indentSpaces,
          mixedIndent: info.mixedIndent
        });
      }
      continue;
    }

    if (info.kind === 'alpha_outline') {
      seenHeadingOrCandidate = true;
      pushBlock({
        type: 'heading_candidate',
        startIdx: idx,
        endIdx: idx,
        marker: info.marker,
        depth: Math.min(6, info.depth),
        indentSpaces: info.indentSpaces,
        parseStatus: 'candidate',
        confidence: 'low',
        isAmbiguous: true,
        mixedIndent: info.mixedIndent,
        candidateMeta: {
          detectedAs: 'numbered_outline',
          confidence: 'low',
          ambiguityCode: 'AMBIGUOUS_NUMBERED_HEADING',
          reason: `Outline marker "${info.marker}" kept as candidate pending review.`
        }
      });
      idx += 1;
      continue;
    }

    if (info.kind === 'unknown') {
      const blk = pushBlock({
        type: 'unknown',
        startIdx: idx,
        endIdx: idx,
        parseStatus: 'unrecognized',
        confidence: 'low',
        isAmbiguous: true
      });
      addAmbiguity({
        blockId: blk.id,
        line: blk.lineStart,
        code: 'UNRECOGNIZED_STRUCTURE',
        message: 'Unrecognized document structure preserved verbatim in canonical blocks.',
        rawSnippet: makeSnippet(decodedLines[idx].content)
      });
      idx += 1;
      continue;
    }

    // Ordinary text lines -> preamble (before first heading/candidate) or paragraph
    const start = idx;
    let end = idx;
    idx += 1;
    while (idx < decodedLines.length) {
      const nextKind = classifySingleLine(decodedLines[idx].content).kind;
      if (nextKind === 'text') {
        end = idx;
        idx += 1;
      } else {
        break;
      }
    }
    pushBlock({
      type: seenHeadingOrCandidate ? 'paragraph' : 'preamble',
      startIdx: start,
      endIdx: end,
      parseStatus: 'recognized',
      confidence: 'high'
    });
  }

  if (rawLines.length > 0 && !hasTrailingNewline) {
    const lastBlk = blocks[blocks.length - 1];
    addAmbiguity({
      blockId: lastBlk.id,
      line: lastBlk.lineEnd,
      code: 'NO_TRAILING_NEWLINE',
      message: 'Document does not end with a trailing newline; preserved verbatim without synthesizing one.',
      rawSnippet: makeSnippet(rawBuffer.subarray(lastBlk.byteStart, lastBlk.byteEnd).toString('utf8'))
    });
  }

  // Verify mathematical partition invariant before returning
  const partitionCheck = verifyBlockPartition(rawBuffer, blocks);
  if (!partitionCheck.valid) {
    const err = new Error(`Block partition invariant violated: ${partitionCheck.errors.join(' ')}`);
    err.statusCode = 422;
    err.code = 'INVALID_BLOCK_PARTITION';
    throw err;
  }

  const sections = buildSectionIndex(blocks, promotedSet);

  // Title determination (explicit > ATX H1 > safe filename provisional > first non-blank line provisional)
  let title = typeof options.title === 'string' ? options.title.trim() : '';
  let titleSource = 'explicit';
  if (!title) {
    const h1 = blocks.find((b) => b.type === 'heading' && b.syntax.depth === 1);
    if (h1 && h1.plainText.trim()) {
      title = h1.plainText.trim();
      titleSource = 'heading';
    } else if (options.filename) {
      title = options.filename.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim();
      titleSource = 'filename_provisional';
      addAmbiguity({
        blockId: blocks[0]?.id || null,
        line: 1,
        code: 'PROVISIONAL_TITLE',
        message: 'No explicit title or H1 heading found; provisional title derived from filename.',
        rawSnippet: title
      });
    } else {
      const firstText = blocks.find((b) => b.type !== 'blank' && b.plainText.trim());
      title = firstText ? makeSnippet(firstText.plainText, 72) : 'Untitled Document';
      titleSource = 'first_line_provisional';
      addAmbiguity({
        blockId: firstText?.id || null,
        line: firstText?.lineStart || 1,
        code: 'PROVISIONAL_TITLE',
        message: 'No explicit title or H1 heading found; provisional title derived from first line.',
        rawSnippet: title
      });
    }
  }

  return {
    title,
    titleSource,
    sourceFormat,
    encoding: 'utf-8',
    hasBom,
    hasTrailingNewline,
    byteLength,
    sha256,
    lineCount: rawLines.length,
    blocks,
    sections,
    headingCandidates,
    ambiguities,
    warnings: [...new Set(warnings)]
  };
}
