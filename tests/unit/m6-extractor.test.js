import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createNarrativeStreamExtractor } from '../../sessions/stream-extractor.js';
import { parseNarrativeTurnOutput } from '../../sessions/turn-parser.js';

function feedCharByChar(extractor, raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    out += extractor.push(raw[i]);
  }
  out += extractor.finish();
  return out;
}

describe('M6.1 Unit — Incremental Narrative JSON Stream Extractor', () => {
  it('streams decoded narration progressively without exposing raw JSON or stateDelta', () => {
    const raw = JSON.stringify({
      narration: 'Lantern light flickers.\n"Step carefully," she said — café €9. 😀',
      dialogue: [{ speaker: 'Marta', line: 'Hold on.' }],
      stateDelta: { setFlags: { secret_flag: true }, narration: 'WRONG_NESTED_VALUE' }
    });
    const ex = createNarrativeStreamExtractor();
    const visible = feedCharByChar(ex, raw);
    assert.equal(visible, 'Lantern light flickers.\n"Step carefully," she said — café €9. 😀');
    assert.equal(ex.getMode(), 'done');
    assert.ok(!visible.includes('stateDelta'));
    assert.ok(!visible.includes('WRONG_NESTED_VALUE'));
  });

  it('handles narration appearing AFTER nested objects/arrays and escaped \\uXXXX surrogate pairs split across chunks', () => {
    const raw = '{"dialogue":[{"speaker":"A","line":"x"}],"meta":{"narration":"NO"},"narration":"Hi \\u00e9 \\uD83D\\uDE00\\\\done"}';
    const ex = createNarrativeStreamExtractor();
    const visible = feedCharByChar(ex, raw);
    assert.equal(visible, 'Hi é 😀\\done');
    const parsed = parseNarrativeTurnOutput(raw);
    assert.equal(parsed.output.narration, visible);
  });

  it('handles optional markdown ```json code fence cleanly', () => {
    const raw = '```json\n{"narration":"Inside fence."}\n```';
    const ex = createNarrativeStreamExtractor();
    const visible = feedCharByChar(ex, raw);
    assert.equal(visible, 'Inside fence.');
  });

  it('streams plain prose fallback cleanly and suppresses array JSON', () => {
    const prose = 'Fog rolls quietly across the harbor planks.';
    const exProse = createNarrativeStreamExtractor();
    assert.equal(feedCharByChar(exProse, prose), prose);
    assert.equal(exProse.getMode(), 'prose');

    const arr = '[{"narration":"not an object"}]';
    const exArr = createNarrativeStreamExtractor();
    assert.equal(feedCharByChar(exArr, arr), '');
    assert.equal(exArr.getMode(), 'suppressed');
  });

  it('never leaks raw braces or malformed JSON when stream truncates inside narration or before key', () => {
    const ex1 = createNarrativeStreamExtractor();
    assert.equal(feedCharByChar(ex1, '{"stateDelta":{"setFlags":{"a":true'), '');
    const ex2 = createNarrativeStreamExtractor();
    assert.equal(feedCharByChar(ex2, '{"narration":"Halfway thro'), 'Halfway thro');
  });
});
