import fs from 'node:fs/promises';
import path from 'node:path';
import { PathSecurityError, assertNoSymlinkEscape, resolveInside } from '../storage/paths.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

/**
 * Safely decode a URL pathname, rejecting malformed percent-encoding or null bytes.
 * @param {string} rawPathname
 * @returns {string}
 */
export function safeDecodePathname(rawPathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    throw new PathSecurityError('Malformed URL encoding.');
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    throw new PathSecurityError('Invalid characters in request path.');
  }
  return decoded;
}

/**
 * Serve static files strictly contained inside uiDir with SPA fallback for HTML routes.
 * @param {string} uiDir
 * @param {string} pathname
 * @param {import('node:http').ServerResponse} res
 * @returns {Promise<boolean>} true if handled
 */
export async function serveStatic(uiDir, pathname, res) {
  let relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (relativePath.length === 0) relativePath = 'index.html';

  const candidate = resolveInside(uiDir, relativePath);
  const safePath = await assertNoSymlinkEscape(uiDir, candidate);

  let targetPath = safePath;
  try {
    const stats = await fs.stat(targetPath);
    if (stats.isDirectory()) {
      targetPath = resolveInside(uiDir, 'index.html');
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      // Only fall back to index.html for extensionless SPA routes (not missing assets)
      if (!path.extname(relativePath)) {
        targetPath = resolveInside(uiDir, 'index.html');
      } else {
        return false;
      }
    } else {
      throw error;
    }
  }

  const ext = path.extname(targetPath).toLowerCase();
  const contentType = MIME_TYPES[ext];
  if (!contentType) return false;

  const content = await fs.readFile(targetPath);
  const cacheControl = ext === '.html' ? 'no-cache' : 'public, max-age=300';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'Content-Length': content.byteLength
  });
  res.end(content);
  return true;
}

/**
 * Create a lightweight method + exact-path HTTP router.
 */
export function createRouter() {
  const routes = [];

  function register(method, pattern, handler) {
    routes.push({ method: method.toUpperCase(), pattern, handler });
  }

  return {
    get: (pattern, handler) => register('GET', pattern, handler),
    post: (pattern, handler) => register('POST', pattern, handler),
    put: (pattern, handler) => register('PUT', pattern, handler),
    patch: (pattern, handler) => register('PATCH', pattern, handler),
    delete: (pattern, handler) => register('DELETE', pattern, handler),
    match(method, pathname) {
      const upper = method.toUpperCase();
      for (const route of routes) {
        if (route.method !== upper) continue;
        if (typeof route.pattern === 'string' && route.pattern === pathname) {
          return { handler: route.handler, params: {} };
        }
        if (route.pattern instanceof RegExp) {
          const m = route.pattern.exec(pathname);
          if (m) return { handler: route.handler, params: m.groups || {} };
        }
      }
      return null;
    }
  };
}
