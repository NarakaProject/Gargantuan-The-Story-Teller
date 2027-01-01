import crypto from 'node:crypto';
import { redactString, redactValue } from '../security/redactor.js';

const REQUEST_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Assign or sanitize a per-request ID and echo it via X-Request-Id.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @returns {string}
 */
export function assignRequestId(req, res) {
  const incoming = req.headers['x-request-id'];
  const requestId =
    typeof incoming === 'string' && REQUEST_ID_RE.test(incoming.trim())
      ? incoming.trim()
      : `req_${crypto.randomUUID()}`;
  res.setHeader('X-Request-Id', requestId);
  return requestId;
}

/**
 * Apply strict local web security headers to every HTTP response.
 * @param {import('node:http').ServerResponse} res
 */
export function applySecurityHeaders(res) {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'"
    ].join('; ')
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

/**
 * Build the exact allowed loopback Host values and Origins for a bound port.
 * @param {number} port
 * @returns {{ hosts: Set<string>, origins: Set<string> }}
 */
export function buildAllowedLoopbackSets(port) {
  const hosts = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`
  ]);
  const origins = new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`
  ]);
  return { hosts, origins };
}

/**
 * Validate Host header to block DNS rebinding attacks against the local server.
 * @param {import('node:http').IncomingMessage} req
 * @param {Set<string>} allowedHosts
 * @returns {boolean}
 */
export function isAllowedHost(req, allowedHosts) {
  const host = req.headers.host;
  if (typeof host !== 'string' || host.trim().length === 0) return false;
  return allowedHosts.has(host.trim().toLowerCase());
}

/**
 * Validate Origin and Sec-Fetch-Site headers on state-changing requests to mitigate CSRF.
 * @param {import('node:http').IncomingMessage} req
 * @param {Set<string>} allowedOrigins
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function checkOrigin(req, allowedOrigins) {
  const method = (req.method || 'GET').toUpperCase();
  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string' && secFetchSite.toLowerCase() === 'cross-site') {
    return { allowed: false, reason: 'Cross-site request rejected.' };
  }

  const origin = req.headers.origin;
  if (origin === undefined) {
    // Non-browser local CLI clients or same-origin GETs may omit Origin.
    // On browser state-changing requests, Origin is sent automatically.
    return { allowed: true };
  }

  if (typeof origin !== 'string' || origin === 'null') {
    return { allowed: false, reason: 'Opaque or invalid Origin rejected.' };
  }

  const normalized = origin.trim().toLowerCase();
  if (!allowedOrigins.has(normalized)) {
    return {
      allowed: false,
      reason: STATE_CHANGING_METHODS.has(method)
        ? 'Cross-origin state-changing request rejected.'
        : 'Cross-origin request rejected.'
    };
  }

  return { allowed: true };
}

/**
 * Send a JSON response with automatic secret redaction and no-store cache control.
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 */
export function sendJson(res, statusCode, payload) {
  const safePayload = redactValue(payload);
  const body = JSON.stringify(safePayload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body, 'utf8')
  });
  res.end(body);
}

/**
 * Send a safe, non-leaking structured error JSON response.
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {string} code
 * @param {string} message
 * @param {string} requestId
 * @param {Record<string, unknown>} [extra]
 */
export function sendError(res, statusCode, code, message, requestId, extra = {}) {
  sendJson(res, statusCode, {
    error: {
      code,
      message: redactString(message),
      requestId,
      ...extra
    }
  });
}

/**
 * Read and parse a bounded JSON request body.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<any>}
 */
export function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      const err = new Error('Expected Content-Type: application/json.');
      err.statusCode = 415;
      err.code = 'UNSUPPORTED_MEDIA_TYPE';
      reject(err);
      return;
    }

    let totalBytes = 0;
    let settled = false;
    const chunks = [];

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        chunks.length = 0;
        const err = new Error('Request body exceeds maximum allowed size.');
        err.statusCode = 413;
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (raw.trim().length === 0) {
          resolve({});
          return;
        }
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Malformed JSON request body.');
        err.statusCode = 400;
        err.code = 'INVALID_JSON';
        reject(err);
      }
    });

    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

const ALLOWED_RAW_DOC_TYPES = new Map([
  ['text/plain', 'plaintext'],
  ['text/markdown', 'markdown']
]);

/**
 * Parse Content-Type header strictly into mediaType + optional charset.
 * @param {string} rawHeader
 */
export function parseRawContentType(rawHeader) {
  const parts = String(rawHeader || '').split(';').map((s) => s.trim()).filter(Boolean);
  const mediaType = (parts[0] || '').toLowerCase();
  const format = ALLOWED_RAW_DOC_TYPES.get(mediaType);
  if (!format) {
    const err = new Error('Expected Content-Type: text/plain or text/markdown.');
    err.statusCode = 415;
    err.code = 'UNSUPPORTED_MEDIA_TYPE';
    throw err;
  }

  for (let i = 1; i < parts.length; i += 1) {
    const m = /^charset\s*=\s*"?([^";]+)"?$/i.exec(parts[i]);
    if (m) {
      const charset = m[1].trim().toLowerCase();
      if (charset !== 'utf-8' && charset !== 'utf8') {
        const err = new Error(`Unsupported charset "${charset}". Only UTF-8 is accepted.`);
        err.statusCode = 415;
        err.code = 'UNSUPPORTED_CHARSET';
        throw err;
      }
    }
  }

  return { mediaType, format };
}

/**
 * Read a raw UTF-8 text/markdown stream with exact byte cap, fatal UTF-8 decode,
 * NUL byte rejection, and aborted/incomplete stream protection.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<{ buffer: Buffer, text: string, format: 'plaintext' | 'markdown', mediaType: string }>}
 */
export function readRawUtf8Body(req, maxBytes) {
  const { mediaType, format } = parseRawContentType(req.headers['content-type']);

  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    let settled = false;
    const chunks = [];

    const fail = (err) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += bufChunk.byteLength;
      if (totalBytes > maxBytes) {
        const err = new Error(`Document exceeds maximum size of ${maxBytes} UTF-8 bytes.`);
        err.statusCode = 413;
        err.code = 'DOCUMENT_TOO_LARGE';
        fail(err);
        req.resume();
        return;
      }
      chunks.push(bufChunk);
    });

    req.on('aborted', () => {
      const err = new Error('Request stream was aborted before completion.');
      err.statusCode = 400;
      err.code = 'STREAM_ABORTED';
      fail(err);
    });

    req.on('close', () => {
      if (!settled && !req.complete) {
        const err = new Error('Request stream closed before completion.');
        err.statusCode = 400;
        err.code = 'STREAM_INCOMPLETE';
        fail(err);
      }
    });

    req.on('end', () => {
      if (settled) return;
      const buffer = Buffer.concat(chunks);
      if (buffer.includes(0x00)) {
        const err = new Error('Document contains disallowed NUL bytes.');
        err.statusCode = 400;
        err.code = 'INVALID_ENCODING';
        fail(err);
        return;
      }
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch {
        const err = new Error('Document body is not valid UTF-8.');
        err.statusCode = 400;
        err.code = 'INVALID_ENCODING';
        fail(err);
        return;
      }
      settled = true;
      resolve({ buffer, text, format, mediaType });
    });

    req.on('error', (error) => {
      fail(error);
    });
  });
}
