import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { makeProviderError } from './contract.js';
import { defaultDnsLookupAll, resolveAndValidateEndpointUrl } from './endpoint-validator.js';

/**
 * Request-scoped DNS-pinned HTTP/HTTPS fetch (M4.2.1).
 *
 * Eliminates DNS rebinding / TOCTOU gaps for custom and local endpoints without
 * runtime dependencies, global DNS monkey-patching, or TLS verification weakening:
 * - Resolves ALL A/AAAA records and validates every address against endpointScope.
 * - Uses `agent: false` so keep-alive pools never carry sockets across DNS changes.
 * - Supplies a request-scoped `lookup` returning strictly the validated addresses.
 * - Preserves original hostname for HTTP Host header, TLS SNI, and cert validation.
 * - Rejects redirects (3xx) without following them.
 * - Honors AbortSignal and returns a standard Response backed by a ReadableStream
 *   so existing bounded stream readers (`readBoundedUtf8Stream`) work unchanged.
 */

function makePinnedLookup(validatedAddresses) {
  return function pinnedLookup(_hostname, options, callback) {
    const opts = typeof options === 'function' ? {} : (options || {});
    const cb = typeof options === 'function' ? options : callback;

    let candidates = validatedAddresses;
    if (opts.family === 4 || opts.family === 6) {
      const filtered = validatedAddresses.filter((a) => a.family === opts.family);
      candidates = filtered.length > 0 ? filtered : [];
    }

    if (candidates.length === 0) {
      const err = new Error('No validated IP address matched requested address family.');
      err.code = 'ENOTFOUND';
      queueMicrotask(() => cb(err));
      return;
    }

    if (opts.all) {
      const list = candidates.map((a) => ({ address: a.address, family: a.family }));
      queueMicrotask(() => cb(null, list));
      return;
    }

    const chosen = candidates[0];
    queueMicrotask(() => cb(null, chosen.address, chosen.family));
  };
}

function buildWebHeaders(rawHeaders) {
  const headers = new Headers();
  if (!rawHeaders || typeof rawHeaders !== 'object') return headers;
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    try {
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, String(item));
      } else {
        headers.set(key, String(value));
      }
    } catch {
      // Ignore invalid header lines rather than crashing response construction
    }
  }
  return headers;
}

function makeAbortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error(typeof reason === 'string' ? reason : 'The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

/**
 * Create a request-scoped validated fetch function bound to endpoint policy.
 *
 * @param {{
 *   endpointScope?: 'public_custom' | 'local',
 *   allowLan?: boolean,
 *   allowPrivate?: boolean,
 *   dnsLookup?: (hostname: string) => Promise<Array<{ address: string, family?: number } | string>>
 * }} [policy]
 */
export function createSafeFetch({
  endpointScope = 'public_custom',
  allowLan = false,
  allowPrivate = false,
  dnsLookup = defaultDnsLookupAll
} = {}) {
  return async function safeFetch(url, init = {}) {
    const signal = init.signal || null;
    if (signal?.aborted) {
      throw makeAbortError(signal);
    }

    const validated = await resolveAndValidateEndpointUrl(url, {
      endpointScope,
      allowLan,
      allowPrivate,
      dnsLookup
    });

    if (signal?.aborted) {
      throw makeAbortError(signal);
    }

    const { parsed, hostname, isIpLiteral, validatedAddresses } = validated;
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : (isHttps ? 443 : 80);
    const method = String(init.method || 'GET').toUpperCase();
    const bodyBuf = init.body === undefined || init.body === null
      ? null
      : (Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body), 'utf8'));

    const headers = { ...(init.headers || {}) };
    const hasContentLength = Object.keys(headers).some((k) => k.toLowerCase() === 'content-length');
    if (bodyBuf && !hasContentLength) {
      headers['Content-Length'] = String(bodyBuf.byteLength);
    }

    const reqOptions = {
      protocol: parsed.protocol,
      hostname,
      port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers,
      agent: false, // Never reuse sockets across independent DNS validations
      lookup: makePinnedLookup(validatedAddresses),
      signal: signal || undefined
    };

    if (isHttps) {
      reqOptions.rejectUnauthorized = true;
      if (!isIpLiteral) {
        reqOptions.servername = hostname; // Preserve TLS SNI and hostname certificate verification
      }
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        fn(arg);
      };

      const req = transport.request(reqOptions, (res) => {
        const status = res.statusCode || 502;
        if (status >= 300 && status < 400) {
          res.resume();
          res.destroy();
          done(
            reject,
            makeProviderError(502, 'INVALID_PROVIDER_RESPONSE', 'Provider attempted an unexpected redirect.')
          );
          return;
        }

        const webHeaders = buildWebHeaders(res.headers);
        const nullBody = status === 204 || status === 205 || status === 304;
        const bodyStream = nullBody ? null : Readable.toWeb(res);

        // Clean up stream if caller aborts mid-response
        if (signal && !nullBody) {
          const onAbort = () => res.destroy(makeAbortError(signal));
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener('abort', onAbort, { once: true });
            res.once('close', () => signal.removeEventListener('abort', onAbort));
          }
        }

        done(
          resolve,
          new Response(bodyStream, {
            status,
            statusText: res.statusMessage || '',
            headers: webHeaders
          })
        );
      });

      req.once('error', (err) => {
        if (signal?.aborted || err?.name === 'AbortError') {
          done(reject, makeAbortError(signal));
          return;
        }
        done(reject, err);
      });

      if (bodyBuf) {
        req.write(bodyBuf);
      }
      req.end();
    });
  };
}
