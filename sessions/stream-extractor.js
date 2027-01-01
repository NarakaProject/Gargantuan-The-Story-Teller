/**
 * Deterministic Incremental Narrative Stream Extractor (M6.1).
 *
 * Extracts progressive player-visible narration text ONLY from the top-level JSON
 * `"narration"` string field while buffering incomplete JSON syntax, escape sequences,
 * and `\uXXXX` surrogate pairs cleanly across arbitrary chunk boundaries.
 *
 * Guarantees:
 * - Never emits raw JSON fragments, braces, field names, or `stateDelta` content.
 * - Handles optional leading ```json ... ``` markdown code fences cleanly.
 * - Only emits plain prose directly when the opening non-whitespace prefix is
 *   unambiguously NOT JSON and NOT a markdown code fence.
 * - Remains strictly provisional — authoritative commit always runs
 *   `parseNarrativeTurnOutput()` on the complete raw response.
 */

const SIMPLE_ESCAPES = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t'
};

export function createNarrativeStreamExtractor() {
  // mode: 'detecting' | 'json' | 'prose' | 'done' | 'suppressed'
  let mode = 'detecting';
  let prefixBuf = '';
  let fenceStripped = false;

  // JSON top-level scanner state
  let jsonBuf = '';
  let jsonPos = 0;
  let depth = 0;
  let expectingKey = false;
  let currentKey = '';
  let state = 'root'; // 'root' | 'key' | 'after_key' | 'value' | 'narration_str' | 'skip_str' | 'done'
  let keyBuf = '';
  let keyEsc = false;
  let keyUnicodeRem = 0;
  let keyUnicodeBuf = '';
  let narrEsc = false;
  let narrUnicodeRem = 0;
  let narrUnicodeBuf = '';
  let pendingHighSurrogate = null;
  let skipEsc = false;
  let emittedCount = 0;

  const isWs = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

  const emitNarration = (out, ch) => {
    const code = ch.charCodeAt(0);
    if (pendingHighSurrogate !== null) {
      if (code >= 0xdc00 && code <= 0xdfff) {
        out.push(String.fromCharCode(pendingHighSurrogate, code));
        pendingHighSurrogate = null;
        emittedCount += 1;
        return;
      }
      out.push(String.fromCharCode(pendingHighSurrogate));
      pendingHighSurrogate = null;
      emittedCount += 1;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      pendingHighSurrogate = code;
      return;
    }
    out.push(ch);
    emittedCount += 1;
  };

  const flushSurrogate = (out) => {
    if (pendingHighSurrogate !== null) {
      out.push(String.fromCharCode(pendingHighSurrogate));
      pendingHighSurrogate = null;
      emittedCount += 1;
    }
  };

  const processJson = (chunk, out) => {
    jsonBuf += chunk;

    while (jsonPos < jsonBuf.length && state !== 'done') {
      const ch = jsonBuf[jsonPos];

      if (state === 'root') {
        if (isWs(ch)) {
          jsonPos += 1;
          continue;
        }
        if (ch === '{') {
          depth = 1;
          expectingKey = true;
          state = 'seek_key';
          jsonPos += 1;
          continue;
        }
        // Unexpected non-object start after detection -> suppress provisional output safely
        mode = 'suppressed';
        return;
      }

      if (state === 'seek_key') {
        if (isWs(ch) || ch === ',') {
          jsonPos += 1;
          continue;
        }
        if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            state = 'done';
            mode = 'done';
          }
          jsonPos += 1;
          continue;
        }
        if (ch === '"') {
          keyBuf = '';
          keyEsc = false;
          keyUnicodeRem = 0;
          keyUnicodeBuf = '';
          state = 'key';
          jsonPos += 1;
          continue;
        }
        mode = 'suppressed';
        return;
      }

      if (state === 'key') {
        jsonPos += 1;
        if (keyUnicodeRem > 0) {
          keyUnicodeBuf += ch;
          keyUnicodeRem -= 1;
          if (keyUnicodeRem === 0) {
            const cp = Number.parseInt(keyUnicodeBuf, 16);
            if (Number.isFinite(cp)) keyBuf += String.fromCharCode(cp);
          }
          continue;
        }
        if (keyEsc) {
          keyEsc = false;
          if (ch === 'u') {
            keyUnicodeRem = 4;
            keyUnicodeBuf = '';
          } else if (Object.prototype.hasOwnProperty.call(SIMPLE_ESCAPES, ch)) {
            keyBuf += SIMPLE_ESCAPES[ch];
          } else {
            keyBuf += ch;
          }
          continue;
        }
        if (ch === '\\') {
          keyEsc = true;
          continue;
        }
        if (ch === '"') {
          currentKey = keyBuf;
          state = 'after_key';
          continue;
        }
        keyBuf += ch;
        continue;
      }

      if (state === 'after_key') {
        if (isWs(ch)) {
          jsonPos += 1;
          continue;
        }
        if (ch === ':') {
          state = 'value';
          jsonPos += 1;
          continue;
        }
        mode = 'suppressed';
        return;
      }

      if (state === 'value') {
        if (isWs(ch)) {
          jsonPos += 1;
          continue;
        }
        if (depth === 1 && currentKey === 'narration' && ch === '"' && emittedCount === 0) {
          narrEsc = false;
          narrUnicodeRem = 0;
          narrUnicodeBuf = '';
          state = 'narration_str';
          jsonPos += 1;
          continue;
        }
        if (ch === '"') {
          skipEsc = false;
          state = 'skip_str';
          jsonPos += 1;
          continue;
        }
        if (ch === '{' || ch === '[') {
          depth += 1;
          state = 'skip_nested';
          jsonPos += 1;
          continue;
        }
        // Primitive value (number / true / false / null)
        state = 'skip_prim';
        jsonPos += 1;
        continue;
      }

      if (state === 'narration_str') {
        jsonPos += 1;
        if (narrUnicodeRem > 0) {
          narrUnicodeBuf += ch;
          narrUnicodeRem -= 1;
          if (narrUnicodeRem === 0) {
            const cp = Number.parseInt(narrUnicodeBuf, 16);
            if (!Number.isFinite(cp)) {
              mode = 'suppressed';
              return;
            }
            emitNarration(out, String.fromCharCode(cp));
          }
          continue;
        }
        if (narrEsc) {
          narrEsc = false;
          if (ch === 'u') {
            narrUnicodeRem = 4;
            narrUnicodeBuf = '';
          } else if (Object.prototype.hasOwnProperty.call(SIMPLE_ESCAPES, ch)) {
            emitNarration(out, SIMPLE_ESCAPES[ch]);
          } else {
            mode = 'suppressed';
            return;
          }
          continue;
        }
        if (ch === '\\') {
          narrEsc = true;
          continue;
        }
        if (ch === '"') {
          flushSurrogate(out);
          state = 'seek_key';
          expectingKey = true;
          continue;
        }
        emitNarration(out, ch);
        continue;
      }

      if (state === 'skip_str') {
        jsonPos += 1;
        if (skipEsc) {
          skipEsc = false;
          continue;
        }
        if (ch === '\\') {
          skipEsc = true;
          continue;
        }
        if (ch === '"') {
          state = depth === 1 ? 'seek_key' : 'skip_nested';
        }
        continue;
      }

      if (state === 'skip_nested') {
        jsonPos += 1;
        if (ch === '"') {
          skipEsc = false;
          state = 'skip_str';
          continue;
        }
        if (ch === '{' || ch === '[') {
          depth += 1;
          continue;
        }
        if (ch === '}' || ch === ']') {
          depth -= 1;
          if (depth === 1) {
            state = 'seek_key';
          } else if (depth === 0) {
            state = 'done';
            mode = 'done';
          }
        }
        continue;
      }

      if (state === 'skip_prim') {
        if (ch === ',' || ch === '}') {
          state = 'seek_key';
          continue;
        }
        jsonPos += 1;
        continue;
      }
    }

    // Drop already-consumed prefix to keep memory flat
    if (jsonPos > 0) {
      jsonBuf = jsonBuf.slice(jsonPos);
      jsonPos = 0;
    }
    void expectingKey;
  };

  return {
    push(rawChunk) {
      if (typeof rawChunk !== 'string' || rawChunk.length === 0) return '';
      if (mode === 'done' || mode === 'suppressed') return '';

      const out = [];

      if (mode === 'detecting') {
        prefixBuf += rawChunk;
        const trimmedStart = prefixBuf.replace(/^\s+/, '');
        if (trimmedStart.length === 0) return '';

        // Wait briefly if it starts with a possible ```json fence
        if (!fenceStripped && trimmedStart.startsWith('`')) {
          const fenceMatch = /^```(?:json)?\s*\r?\n/i.exec(trimmedStart);
          if (fenceMatch) {
            fenceStripped = true;
            const afterFence = trimmedStart.slice(fenceMatch[0].length);
            prefixBuf = afterFence;
            const innerStart = afterFence.replace(/^\s+/, '');
            if (innerStart.length === 0) return '';
            if (innerStart[0] === '{') {
              mode = 'json';
              processJson(afterFence, out);
              return out.join('');
            }
            if (innerStart[0] === '[') {
              mode = 'suppressed';
              return '';
            }
            mode = 'prose';
            return afterFence;
          }
          if (trimmedStart.length < 16 && !trimmedStart.includes('\n')) {
            return ''; // Keep buffering potential fence header
          }
          // Not a valid JSON fence -> fall through to prose
          mode = 'prose';
          const text = prefixBuf;
          prefixBuf = '';
          return text;
        }

        if (trimmedStart[0] === '{') {
          mode = 'json';
          const data = trimmedStart;
          prefixBuf = '';
          processJson(data, out);
          return out.join('');
        }

        if (trimmedStart[0] === '[') {
          mode = 'suppressed';
          prefixBuf = '';
          return '';
        }

        // Unambiguously plain prose (doesn't start with {, [, or backtick fence)
        mode = 'prose';
        const text = prefixBuf;
        prefixBuf = '';
        return text;
      }

      if (mode === 'json') {
        processJson(rawChunk, out);
        return out.join('');
      }

      if (mode === 'prose') {
        return rawChunk;
      }

      return '';
    },

    finish() {
      const out = [];
      if (mode === 'json') {
        flushSurrogate(out);
      } else if (mode === 'detecting') {
        const trimmedStart = prefixBuf.replace(/^\s+/, '');
        if (trimmedStart.length > 0 && !trimmedStart.startsWith('{') && !trimmedStart.startsWith('[') && !trimmedStart.startsWith('```')) {
          out.push(prefixBuf);
        }
        prefixBuf = '';
      }
      return out.join('');
    },

    getMode() {
      return mode;
    }
  };
}
