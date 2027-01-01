import net from 'node:net';
import { makeProviderError } from './contract.js';

/**
 * Practical URL validation & normalization for OpenAI-compatible custom endpoints.
 * Prevents malformed URLs, embedded credentials, non-HTTPS schemes, loopback/private/link-local
 * SSRF targets, and duplicated `/v1/v1/chat/completions` paths.
 */

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast/reserved
  return false;
}

function isPrivateIpv6(rawHost) {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1') return true;
  if (host.startsWith('fe80:') || host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) return true;
  if (host.startsWith('fc') || host.startsWith('fd')) return true;
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice(7);
    if (net.isIPv4(mapped)) return isPrivateIpv4(mapped);
  }
  return false;
}

function isBlockedHostname(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const ipType = net.isIP(h);
  if (ipType === 4) return isPrivateIpv4(h);
  if (ipType === 6) return isPrivateIpv6(h);
  return false;
}

/**
 * Validate and normalize an OpenAI-compatible base URL.
 * Returns base URL WITHOUT trailing slash and WITHOUT trailing `/v1`
 * so callers consistently append `/v1/chat/completions` or `/v1/models`.
 */
export function normalizeOpenAiCompatibleBaseUrl(rawUrl, { allowPrivate = false } = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Base URL is required.');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 512) {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Base URL is too long.');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Malformed base URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Custom provider endpoints must use HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Credentials inside endpoint URL are not allowed.');
  }
  if (parsed.search || parsed.hash) {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Query strings and fragments are not allowed in base URL.');
  }
  if (!allowPrivate && isBlockedHostname(parsed.hostname)) {
    throw makeProviderError(400, 'BLOCKED_ENDPOINT_HOST', 'Loopback, private-network, and link-local endpoints are blocked by default.');
  }

  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname.toLowerCase().endsWith('/chat/completions')) {
    pathname = pathname.slice(0, -'/chat/completions'.length).replace(/\/+$/, '');
  }
  if (pathname.toLowerCase().endsWith('/v1')) {
    pathname = pathname.slice(0, -3).replace(/\/+$/, '');
  }

  const origin = parsed.origin;
  return `${origin}${pathname}`;
}

export function buildChatCompletionsUrl(rawBaseUrl, options) {
  const base = normalizeOpenAiCompatibleBaseUrl(rawBaseUrl, options);
  return `${base}/v1/chat/completions`;
}

export function buildModelsUrl(rawBaseUrl, options) {
  const base = normalizeOpenAiCompatibleBaseUrl(rawBaseUrl, options);
  return `${base}/v1/models`;
}
