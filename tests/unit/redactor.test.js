import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  clearRegisteredSecrets,
  createLogger,
  maskKey,
  redactString,
  redactValue,
  registerSecret,
  unregisterSecret
} from '../../security/redactor.js';

afterEach(() => {
  clearRegisteredSecrets();
});

describe('security/redactor', () => {
  it('masks provider keys without revealing secret bodies', () => {
    assert.equal(maskKey('gsk_1234567890abcdefWXYZ'), '****...WXYZ');
    assert.equal(maskKey('AIzaSyA1234567890bcdefgh'), '****...efgh');
    assert.equal(maskKey('short'), '****');
    assert.equal(maskKey(''), '****');
  });

  it('redacts known provider key patterns and auth tokens in strings', () => {
    const groqFake = 'gsk_testFakeGroqKeyValue123456';
    const geminiFake = 'AIzaSyFakeGeminiKeyValue987654';
    const input = `fail groq=${groqFake} gemini=${geminiFake} Bearer secretToken123456 ?key=abcDEF123456`;
    const output = redactString(input);

    assert.equal(output.includes(groqFake), false);
    assert.equal(output.includes(geminiFake), false);
    assert.equal(output.includes('secretToken123456'), false);
    assert.equal(output.includes('abcDEF123456'), false);
    assert.match(output, /\[REDACTED\]/);
  });

  it('redacts explicitly registered custom secrets and clears them on unregister/clear', () => {
    const custom = 'custom-secret-phrase-xyz987';
    registerSecret(custom);
    assert.equal(redactString(`leak: ${custom}`), 'leak: [REDACTED]');

    unregisterSecret(custom);
    assert.equal(redactString(`safe: ${custom}`), `safe: ${custom}`);
  });

  it('recursively redacts objects, errors, and circular references safely', () => {
    const payload = {
      ok: true,
      apiKey: 'not-even-a-prefix-secret',
      nested: {
        authorization: 'Bearer abcdef1234567890',
        note: 'Using gsk_inlineSecretKey999999999'
      },
      err: new Error('Provider rejected AIzaSyInlineErrorKey123456')
    };
    payload.self = payload;

    const clean = redactValue(payload);
    assert.equal(clean.ok, true);
    assert.equal(clean.apiKey, '[REDACTED]');
    assert.equal(clean.nested.authorization, '[REDACTED]');
    assert.equal(clean.nested.note.includes('gsk_inlineSecretKey999999999'), false);
    assert.equal(clean.err.message.includes('AIzaSyInlineErrorKey123456'), false);
    assert.equal(clean.self, '[Circular]');
  });

  it('preserves shared non-circular references without marking them circular', () => {
    const sharedWarnings = ['Notice one', 'Notice two'];
    const payload = {
      nested: { warnings: sharedWarnings },
      warnings: sharedWarnings
    };
    const clean = redactValue(payload);
    assert.deepEqual(clean.nested.warnings, sharedWarnings);
    assert.deepEqual(clean.warnings, sharedWarnings);
  });

  it('logger always emits redacted structured JSON', () => {
    const lines = [];
    const logger = createLogger({ scope: 'test', writer: (l) => lines.push(l) });
    logger.error('Request failed for gsk_loggedFakeKey123456789', {
      masterPassword: 'super-secret-password'
    });

    assert.equal(lines.length, 1);
    assert.equal(lines[0].includes('gsk_loggedFakeKey123456789'), false);
    assert.equal(lines[0].includes('super-secret-password'), false);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.scope, 'test');
    assert.equal(parsed.meta.masterPassword, '[REDACTED]');
  });
});
