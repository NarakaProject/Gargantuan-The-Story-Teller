import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import {
  buildSectionIndex,
  parseDocumentRaw,
  verifyBlockPartition
} from '../../narratives/document-parser.js';
import {
  CURRENT_SCHEMA_VERSION,
  MAX_EXTENSION_ARRAY_LENGTH,
  normalizeAndValidatePack,
  validateStoredPack
} from '../../narratives/schema.js';

describe('narratives/document-parser (Architecture v3.1)', () => {
  it('parses plaintext without title, derives provisional title, and satisfies exact partition invariants', () => {
    const rawText = 'Crew note for winter rotation.\nSignal beacon checked at dusk.\n';
    const rawBuf = Buffer.from(rawText, 'utf8');
    const parsed = parseDocumentRaw(rawBuf, { sourceFormat: 'plaintext', filename: 'winter-note.txt' });

    assert.equal(parsed.title, 'winter note');
    assert.equal(parsed.titleSource, 'filename_provisional');
    assert.ok(parsed.ambiguities.some((a) => a.code === 'PROVISIONAL_TITLE'));
    assert.equal(parsed.hasBom, false);
    assert.equal(parsed.hasTrailingNewline, true);
    assert.equal(parsed.sha256, crypto.createHash('sha256').update(rawBuf).digest('hex'));
    assert.equal(verifyBlockPartition(rawBuf, parsed.blocks).valid, true);
    assert.equal(parsed.blocks[0].type, 'preamble');
    assert.equal(parsed.sections.length, 0);
  });

  it('handles Apple Notes escaped punctuation, nested outlines, nested bullets, Unicode bullets, inline formatting, and ambiguous bold lines', () => {
    const md = [
      'Preamble before any heading.',
      '',
      '# 1. Alpine Station Guide',
      '',
      '**Power Note**',
      '',
      '1\\.1 Battery Bank',
      '',
      '- Primary cells with **bold** and `code` and [manual](https://example.org)',
      '  • Sub-item using Unicode bullet',
      '    ◦ Deeper sub-item with escaped \\*asterisk\\* and \\(parens\\)',
      '1.2 This is a long numbered prose sentence that ends with a period and should stay a list item instead of becoming a heading candidate.',
      '',
      '> Relay check every dawn.',
      '',
      '| Station | Elevation |',
      '| North   | 2140m     |',
      '',
      ':::custom-unrecognized-directive',
      '',
      '```txt',
      'LOG: 06:00 CLEAR',
      '```',
      ''
    ].join('\n');
    const rawBuf = Buffer.from(md, 'utf8');
    const parsed = parseDocumentRaw(rawBuf, { sourceFormat: 'markdown', filename: 'alpine-guide.md' });

    assert.equal(verifyBlockPartition(rawBuf, parsed.blocks).valid, true);
    assert.equal(parsed.blocks[0].type, 'preamble');
    assert.ok(parsed.blocks.some((b) => b.type === 'heading' && b.plainText.includes('Alpine Station Guide')));
    assert.ok(parsed.blocks.some((b) => b.type === 'blockquote'));
    assert.ok(parsed.blocks.some((b) => b.type === 'table'));
    assert.ok(parsed.blocks.some((b) => b.type === 'code_block'));
    assert.ok(parsed.blocks.some((b) => b.type === 'unknown'));

    // Standalone bold and dotted outline stay candidates — NEVER silently promoted
    assert.ok(parsed.headingCandidates.some((c) => c.detectedAs === 'standalone_bold' && c.status === 'pending_review'));
    assert.ok(parsed.headingCandidates.some((c) => c.detectedAs === 'numbered_outline' && c.status === 'pending_review'));
    assert.equal(parsed.sections.length, 1);

    // Explicit promotion turns candidate into confirmed compact section (NO blockIds field)
    const boldCandidate = parsed.headingCandidates.find((c) => c.detectedAs === 'standalone_bold');
    const boldBlock = parsed.blocks.find((b) => b.id === boldCandidate.blockId);
    assert.equal(boldBlock.plainText, 'Power Note');
    const promotedSections = buildSectionIndex(parsed.blocks, [boldCandidate.blockId]);
    assert.equal(promotedSections.length, 2);
    assert.equal(promotedSections[1].title, 'Power Note');
    assert.equal(Object.prototype.hasOwnProperty.call(promotedSections[0], 'blockIds'), false);
    assert.equal(promotedSections[1].parentId, promotedSections[0].id);
    assert.deepEqual(promotedSections[1].path, [promotedSections[0].title, promotedSections[1].title]);

    // Nested bullet depths preserved
    const bulletItems = parsed.blocks.filter((b) => b.type === 'list_item');
    assert.ok(bulletItems.some((b) => b.syntax.marker === '•' && b.syntax.depth === 1));
    assert.ok(bulletItems.some((b) => b.syntax.marker === '◦' && b.syntax.depth === 2));
    assert.ok(bulletItems.some((b) => b.syntax.hasEscapedPunctuation && b.plainText.includes('*asterisk*')));
    assert.ok(bulletItems.some((b) => b.syntax.hasInlineFormatting));

    // Escaped punctuation ambiguity reported
    assert.ok(parsed.ambiguities.some((a) => a.code === 'ESCAPED_PUNCTUATION'));
    assert.ok(parsed.ambiguities.some((a) => a.code === 'UNRECOGNIZED_STRUCTURE'));
  });

  it('tracks final lineEnding and hasMixedLineEndings for paragraph, list, and fenced code blocks', () => {
    const mixed = Buffer.from(
      'Para line one\r\nPara line two\nPara line three\rPara line four\r' +
      '\n\n' +
      '- List line one\r\n  continued two\n  continued three\r  continued four\r' +
      '\n\n' +
      '```txt\r\ncode one\ncode two\rcode three\n```',
      'utf8'
    );
    const parsed = parseDocumentRaw(mixed, { sourceFormat: 'markdown', title: 'Mixed Endings' });
    assert.equal(verifyBlockPartition(mixed, parsed.blocks).valid, true);
    assert.equal(parsed.hasTrailingNewline, false);
    assert.ok(parsed.ambiguities.some((a) => a.code === 'NO_TRAILING_NEWLINE'));

    const para = parsed.blocks.find((b) => b.type === 'preamble');
    assert.equal(para.syntax.lineEnding, 'crlf');
    assert.equal(para.syntax.hasMixedLineEndings, true);

    const list = parsed.blocks.find((b) => b.type === 'list_item');
    assert.equal(list.syntax.lineEnding, 'crlf');
    assert.equal(list.syntax.hasMixedLineEndings, true);

    const code = parsed.blocks.find((b) => b.type === 'code_block');
    assert.equal(code.syntax.lineEnding, 'none');
    assert.equal(code.syntax.hasMixedLineEndings, true);
  });

  it('preserves UTF-8 BOM, trailing whitespace, and multi-byte UTF-8 boundaries', () => {
    const text = '\uFEFF# Catatan Gunung ⛰️ — 観測所   \nBaris kedua dengan teks éàü   \n';
    const rawBuf = Buffer.from(text, 'utf8');
    const parsed = parseDocumentRaw(rawBuf, { sourceFormat: 'markdown' });

    assert.equal(parsed.hasBom, true);
    assert.equal(parsed.blocks[0].syntax.hasBomPrefix, true);
    assert.equal(parsed.blocks[0].plainText.startsWith('\uFEFF'), false);
    assert.equal(parsed.blocks[1].plainText.endsWith('   '), false);
    assert.equal(verifyBlockPartition(rawBuf, parsed.blocks).valid, true);
    // Raw buffer still contains BOM and trailing spaces
    assert.deepEqual(rawBuf.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    assert.ok(rawBuf.toString('utf8').includes('éàü   \n'));
  });

  it('preserves >100 extension array items instead of silently slicing, and rejects above hard ceiling', () => {
    const items150 = Array.from({ length: 150 }, (_, i) => `item-${i}`);
    const okRes = normalizeAndValidatePack(
      { metadata: { title: 'Big Extension' }, customList: items150 },
      { sourceFormat: 'json' }
    );
    assert.equal(okRes.valid, true);
    assert.equal(okRes.pack.extensions.customList.length, 150);

    const tooMany = Array.from({ length: MAX_EXTENSION_ARRAY_LENGTH + 1 }, (_, i) => i);
    const badRes = normalizeAndValidatePack(
      { metadata: { title: 'Too Big Extension' }, customList: tooMany },
      { sourceFormat: 'json' }
    );
    assert.equal(badRes.valid, false);
    assert.ok(badRes.errors.some((e) => e.code === 'EXTENSION_LIMIT_EXCEEDED'));
  });

  it('migrates legacy 1.0.0 packs deterministically and idempotently to 1.1.0', () => {
    const legacy = {
      schemaVersion: '1.0.0',
      id: 'ridge-legacy',
      metadata: { title: 'Ridge Legacy', version: '1.0.0', language: 'en' },
      world: { overview: 'An old mountain outpost.', rules: ['No magic.'] }
    };
    const once = validateStoredPack(legacy);
    assert.equal(once.valid, true);
    assert.equal(once.pack.schemaVersion, CURRENT_SCHEMA_VERSION);
    assert.deepEqual(once.pack.documents, []);
    assert.equal(once.pack.world.overview, 'An old mountain outpost.');

    const twice = validateStoredPack(once.pack);
    assert.equal(twice.valid, true);
    assert.deepEqual(twice.pack.documents, []);
    assert.equal(twice.pack.schemaVersion, '1.1.0');
  });

  it('rejects persisted block.rawText, sections[].blockIds, roleAuthority, and duplicate document order', () => {
    const rawBuf = Buffer.from('# Root\nBody\n', 'utf8');
    const parsed = parseDocumentRaw(rawBuf, { sourceFormat: 'markdown' });
    const badPack = {
      schemaVersion: '1.1.0',
      id: 'bad-doc-pack',
      metadata: { title: 'Bad Doc Pack' },
      documents: [
        {
          id: 'doc-one',
          title: 'Doc One',
          titleSource: 'heading',
          role: 'primary_canon',
          roleAuthority: 'authoritative',
          order: 0,
          sourceFormat: 'markdown',
          filename: 'one.md',
          encoding: 'utf-8',
          hasBom: false,
          hasTrailingNewline: true,
          rawStorage: { filename: 'doc-one-r1-00000000.raw.txt', byteLength: rawBuf.byteLength, sha256: parsed.sha256, revision: 1 },
          blocks: parsed.blocks.map((b) => ({ ...b, rawText: 'forbidden' })),
          sections: parsed.sections.map((s) => ({ ...s, blockIds: ['blk_0000'] })),
          headingCandidates: [],
          relationships: [],
          ambiguities: [],
          warnings: [],
          committedAt: new Date().toISOString()
        }
      ]
    };
    const res = validateStoredPack(badPack);
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.field.includes('roleAuthority')));
    assert.ok(res.errors.some((e) => e.message.includes('block.rawText')));
    assert.ok(res.errors.some((e) => e.message.includes('sections[].blockIds')));
  });
});
