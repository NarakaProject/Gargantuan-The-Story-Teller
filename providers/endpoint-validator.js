import dns from 'node:dns';
import net from 'node:net';
import { makeProviderError } from './contract.js';

/**
 * Practical URL validation & normalization for custom and local provider endpoints (M4.2).
 *
 * Scopes:
 * - 'public_custom' (default): HTTPS only; blocks loopback, private LAN, link-local,
 *   metadata, unspecified/multicast IPs, embedded credentials, query strings, fragments.
 * - 'local': HTTP or HTTPS allowed on loopback always; HTTP or HTTPS allowed on private
 *   RFC1918 / IPv6 ULA / `.local` ONLY when `allowLan: true`; link-local (169.254.x.x /
 *   fe80::), unspecified (0.0.0.0 / ::), CGNAT, and multicast are always blocked;
 *   public non-local HTTP is ALWAYS rejected.
 */

function parseIpv4Octets(ip) {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function unwrapIpv6MappedIpv4(rawHost) {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host.startsWith('::ffff:')) return null;
  const tail = host.slice(7);
  if (net.isIPv4(tail)) return tail;
  // WHATWG URL serializes IPv4-mapped IPv6 addresses as hex pairs, e.g. ::ffff:7f00:1
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (hexMatch) {
    const hi = Number.parseInt(hexMatch[1], 16);
    const lo = Number.parseInt(hexMatch[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isAlwaysBlockedIpv4(ip) {
  const parts = parseIpv4Octets(ip);
  if (!parts) return true;
  const [a, b] = parts;
  if (a === 0) return true; // unspecified / "this network"
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isLoopbackIpv4(ip) {
  const parts = parseIpv4Octets(ip);
  return Boolean(parts && parts[0] === 127);
}

function isPrivateLanIpv4(ip) {
  const parts = parseIpv4Octets(ip);
  if (!parts) return false;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isAlwaysBlockedIpv6(rawHost) {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = unwrapIpv6MappedIpv4(host);
  if (mapped) return isAlwaysBlockedIpv4(mapped);
  if (host === '::' || host === '0:0:0:0:0:0:0:0') return true;
  if (
    host.startsWith('fe80:') ||
    host.startsWith('fe8') ||
    host.startsWith('fe9') ||
    host.startsWith('fea') ||
    host.startsWith('feb')
  ) {
    return true;
  }
  if (host.startsWith('ff')) return true; // multicast
  return false;
}

function isLoopbackIpv6(rawHost) {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = unwrapIpv6MappedIpv4(host);
  if (mapped) return isLoopbackIpv4(mapped);
  return host === '::1' || host === '0:0:0:0:0:0:0:1';
}

function isPrivateLanIpv6(rawHost) {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = unwrapIpv6MappedIpv4(host);
  if (mapped) return isPrivateLanIpv4(mapped);
  return host.startsWith('fc') || host.startsWith('fd');
}

export function classifyEndpointHost(rawHostname) {
  const h = String(rawHostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return 'blocked';
  const ipType = net.isIP(h);
  if (ipType === 4) {
    if (isAlwaysBlockedIpv4(h)) return 'blocked';
    if (isLoopbackIpv4(h)) return 'loopback';
    if (isPrivateLanIpv4(h)) return 'private_lan';
    return 'public';
  }
  if (ipType === 6) {
    if (isAlwaysBlockedIpv6(h)) return 'blocked';
    if (isLoopbackIpv6(h)) return 'loopback';
    if (isPrivateLanIpv6(h)) return 'private_lan';
    return 'public';
  }
  if (h === 'localhost' || h.endsWith('.localhost')) return 'loopback';
  if (h.endsWith('.local')) return 'private_lan';
  if (h.endsWith('.internal')) return 'blocked';
  return 'public';
}

/**
 * Validate URL syntax, scheme, credentials, query/hash, port, and host policy.
 * Returns { parsed, hostClass, origin, pathname }.
 */
export function validateEndpointUrl(rawUrl, { endpointScope = 'public_custom', allowLan = false, allowPrivate = false } = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Base URL is required.');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 512) {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Base URL is too long.');
  }
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Base URL must not contain whitespace or control characters.');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Malformed base URL.');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Only HTTP and HTTPS endpoints are supported.');
  }
  if (parsed.username || parsed.password) {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Credentials inside endpoint URL are not allowed.');
  }
  if (parsed.search || parsed.hash) {
    throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Query strings and fragments are not allowed in base URL.');
  }
  if (parsed.port !== '') {
    const portNum = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Invalid endpoint port.');
    }
  }

  const hostClass = classifyEndpointHost(parsed.hostname);

  if (endpointScope === 'local') {
    if (hostClass === 'blocked') {
      throw makeProviderError(400, 'BLOCKED_ENDPOINT_HOST', 'Link-local, metadata, unspecified, and internal hosts are always blocked.');
    }
    if (hostClass === 'private_lan' && !allowLan) {
      throw makeProviderError(400, 'LAN_OPT_IN_REQUIRED', 'Private LAN endpoints require enabling the "Allow LAN / private network" option.');
    }
    if (hostClass === 'public' && parsed.protocol !== 'https:') {
      throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Public non-local endpoints must use HTTPS. Plain HTTP is only permitted on loopback or opted-in LAN hosts.');
    }
  } else {
    // 'public_custom' (default strict policy)
    if (parsed.protocol !== 'https:') {
      throw makeProviderError(400, 'INVALID_ENDPOINT_URL', 'Custom public provider endpoints must use HTTPS.');
    }
    if (!allowPrivate && hostClass !== 'public') {
      throw makeProviderError(400, 'BLOCKED_ENDPOINT_HOST', 'Loopback, private-network, and link-local endpoints are blocked for public custom providers. Use a Local Provider instead.');
    }
  }

  return {
    parsed,
    hostClass,
    origin: parsed.origin,
    pathname: parsed.pathname.replace(/\/+$/, '')
  };
}

/**
 * Default DNS resolver returning all OS-resolved A/AAAA records for a hostname.
 * Never cached persistently and never modifies process-wide DNS configuration.
 */
export async function defaultDnsLookupAll(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function unbracketHost(hostname) {
  return String(hostname || '').replace(/^\[|\]$/g, '');
}

/**
 * Validate EVERY resolved IP address against the exact same endpoint policy
 * used for literal IPs. Mixed allowed + prohibited answers are rejected.
 */
export function validateResolvedAddresses(
  parsed,
  addresses,
  { endpointScope = 'public_custom', allowLan = false, allowPrivate = false } = {}
) {
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw makeProviderError(502, 'ENDPOINT_DNS_FAILED', 'Endpoint hostname resolved to no usable IP addresses.');
  }

  const normalized = [];
  for (const entry of addresses) {
    const rawAddr = typeof entry === 'string' ? entry : entry?.address;
    const addr = unbracketHost(rawAddr).trim();
    const family = net.isIP(addr);
    if (family !== 4 && family !== 6) {
      throw makeProviderError(502, 'ENDPOINT_DNS_FAILED', 'Endpoint DNS returned a malformed IP address.');
    }
    const addrClass = classifyEndpointHost(addr);

    if (endpointScope === 'local') {
      if (addrClass === 'blocked') {
        throw makeProviderError(
          400,
          'BLOCKED_ENDPOINT_ADDRESS',
          'Endpoint hostname resolved to a prohibited link-local, metadata, unspecified, or reserved address.'
        );
      }
      if (addrClass === 'private_lan' && !allowLan) {
        throw makeProviderError(
          400,
          'LAN_OPT_IN_REQUIRED',
          'Endpoint hostname resolved to a private LAN address; enable "Allow LAN / private network" to permit it.'
        );
      }
      if (addrClass === 'public' && parsed.protocol !== 'https:') {
        throw makeProviderError(
          400,
          'INVALID_ENDPOINT_URL',
          'Endpoint hostname resolved to a public address, which requires HTTPS.'
        );
      }
    } else if (!allowPrivate && addrClass !== 'public') {
      throw makeProviderError(
        400,
        'BLOCKED_ENDPOINT_ADDRESS',
        'Endpoint hostname resolved to a prohibited non-public address.'
      );
    }

    normalized.push({ address: addr, family, addrClass });
  }

  return normalized;
}

/**
 * Full async endpoint validation including DNS resolution for hostnames.
 * Literal IPv4/IPv6 addresses skip DNS lookup cleanly.
 */
export async function resolveAndValidateEndpointUrl(
  rawUrl,
  { endpointScope = 'public_custom', allowLan = false, allowPrivate = false, dnsLookup = defaultDnsLookupAll } = {}
) {
  const base = validateEndpointUrl(rawUrl, { endpointScope, allowLan, allowPrivate });
  const hostname = unbracketHost(base.parsed.hostname);
  const ipFamily = net.isIP(hostname);

  if (ipFamily === 4 || ipFamily === 6) {
    return {
      ...base,
      hostname,
      isIpLiteral: true,
      validatedAddresses: [{ address: hostname, family: ipFamily, addrClass: base.hostClass }]
    };
  }

  let resolved;
  try {
    resolved = await dnsLookup(hostname);
  } catch {
    throw makeProviderError(502, 'ENDPOINT_DNS_FAILED', 'Failed to resolve endpoint hostname via DNS.');
  }

  const validatedAddresses = validateResolvedAddresses(base.parsed, resolved, {
    endpointScope,
    allowLan,
    allowPrivate
  });

  return {
    ...base,
    hostname,
    isIpLiteral: false,
    validatedAddresses
  };
}

function stripTrailingSuffixes(pathname, suffixes) {
  let out = pathname.replace(/\/+$/, '');
  let changed = true;
  while (changed) {
    changed = false;
    const lower = out.toLowerCase();
    for (const s of suffixes) {
      if (lower.endsWith(s)) {
        out = out.slice(0, -s.length).replace(/\/+$/, '');
        changed = true;
        break;
      }
    }
  }
  return out;
}

/**
 * Validate and normalize an OpenAI-compatible base URL.
 * Returns origin+prefix WITHOUT trailing slash and WITHOUT trailing `/v1`.
 */
export function normalizeOpenAiCompatibleBaseUrl(rawUrl, options = {}) {
  const { origin, pathname } = validateEndpointUrl(rawUrl, options);
  const cleaned = stripTrailingSuffixes(pathname, ['/chat/completions', '/models', '/v1']);
  return `${origin}${cleaned}`;
}

export function buildChatCompletionsUrl(rawBaseUrl, options) {
  const base = normalizeOpenAiCompatibleBaseUrl(rawBaseUrl, options);
  return `${base}/v1/chat/completions`;
}

export function buildModelsUrl(rawBaseUrl, options) {
  const base = normalizeOpenAiCompatibleBaseUrl(rawBaseUrl, options);
  return `${base}/v1/models`;
}

/**
 * Validate and normalize an Anthropic Messages-compatible base URL.
 * Accepts:
 *   https://gateway.example.com
 *   https://gateway.example.com/v1
 *   https://gateway.example.com/v1/messages
 *   https://gateway.example.com/proxy/anthropic/v1
 * Returns origin+prefix WITHOUT trailing `/v1` or `/v1/messages`.
 */
export function normalizeAnthropicBaseUrl(rawUrl, options = {}) {
  const { origin, pathname } = validateEndpointUrl(rawUrl, options);
  const cleaned = stripTrailingSuffixes(pathname, ['/messages', '/models', '/v1']);
  return `${origin}${cleaned}`;
}

export function buildAnthropicMessagesUrl(rawBaseUrl, options) {
  const base = normalizeAnthropicBaseUrl(rawBaseUrl, options);
  return `${base}/v1/messages`;
}

export function buildAnthropicModelsUrl(rawBaseUrl, options) {
  const base = normalizeAnthropicBaseUrl(rawBaseUrl, options);
  return `${base}/v1/models`;
}

/**
 * Validate and normalize an Ollama native API base URL.
 * Accepts:
 *   http://localhost:11434
 *   http://127.0.0.1:11434/api
 *   http://localhost:11434/api/chat
 *   http://localhost:11434/api/tags
 * Returns origin+prefix WITHOUT trailing `/api` or `/api/*`.
 */
export function normalizeOllamaBaseUrl(rawUrl, options = {}) {
  const { origin, pathname } = validateEndpointUrl(rawUrl, { endpointScope: 'local', ...options });
  const cleaned = stripTrailingSuffixes(pathname, ['/api/chat', '/api/tags', '/api/generate', '/api']);
  return `${origin}${cleaned}`;
}

export function buildOllamaChatUrl(rawBaseUrl, options) {
  const base = normalizeOllamaBaseUrl(rawBaseUrl, options);
  return `${base}/api/chat`;
}

export function buildOllamaTagsUrl(rawBaseUrl, options) {
  const base = normalizeOllamaBaseUrl(rawBaseUrl, options);
  return `${base}/api/tags`;
}
