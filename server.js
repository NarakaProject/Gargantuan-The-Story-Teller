import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listModels, generateText, streamChat } from './lib/ai.js';
import {
  checkDefaultProviderUpdates,
  clearDefaultProviderCookies,
  getDefaultProviderStatus,
  getDefaultServiceApiKey,
  saveDefaultProviderCookies,
  startBackgroundUpdateWatcher,
  startDefaultService,
  stopAllServices,
  updateDefaultProviderConfig,
  updateDefaultService
} from './lib/default-provider.js';
import { buildMessages, maybeSummarize } from './lib/narrator.js';
import {
  generateCloudflareBanner,
  listCloudflareImageModels,
  testCloudflareConnection
} from './lib/images.js';
import {
  WORLD_ASSETS_DIR,
  deleteSession,
  deleteWorld,
  deleteWorldBannerFile,
  exportSession,
  exportWorld,
  getSession,
  getSettings,
  importSession,
  importWorld,
  isSafeBannerFilename,
  listSessions,
  listWorlds,
  makeId,
  saveSession,
  saveSettings,
  saveWorld,
  saveWorldBannerFile,
  toPublicSettings
} from './lib/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(await fs.readFile(path.join(__dirname, 'package.json'), 'utf8'));
const APP_VERSION = String(PKG.version || '2.0.0');
const UI_DIR = path.join(__dirname, 'ui');
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 4310);

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:') return false;
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false;
    if (String(parsed.port || '80') !== String(PORT)) return false;
    if (req.headers.host && parsed.host !== req.headers.host) return false;
    return true;
  } catch {
    return false;
  }
}

function sendJsonDownload(res, filename, data) {
  const safeName = String(filename || 'export').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'export';
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="${safeName}.json"`,
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data, null, 2));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function sendSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  const totalLimit = 10 * 1024 * 1024;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > totalLimit) throw new Error('Request body too large.');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : (pathname === '/favicon.ico' ? 'favicon.svg' : pathname.replace(/^\/+/, ''));
  const full = path.resolve(UI_DIR, rel);
  if (!full.startsWith(UI_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const data = await fs.readFile(full);
    const ext = path.extname(full);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}

function looksLikeAiErrorText(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (s.startsWith('{') && /"error"\s*:/.test(s)) return true;
  return /^(i encountered an error|i seem to be encountering an error|i'm sorry,? i (can't|cannot|couldn't)|sorry,? something went wrong|something went wrong\.?\s*please try again|an error occurred|error:|unable to generate|could not complete your request|i can try to find an image|i can't create (it|an image|images) right now|i cannot (generate|create) (an )?image)|can i try something else for you\?|image creation isn't available|you're signed out.*image/i.test(s);
}

async function generateCleanText({ settings, messages, sanitize = (t) => t, maxAttempts = 3 }) {
  let lastBad = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const r = await generateText({ settings, messages });
    const cleaned = sanitize(r.text);
    if (cleaned && !looksLikeAiErrorText(cleaned)) {
      return { text: cleaned, provider: r.provider, model: r.model, attempts: attempt };
    }
    lastBad = cleaned;
  }
  const err = new Error('AI returned a temporary error or refusal instead of text. Please try again.');
  err.status = 502;
  err.sample = lastBad;
  throw err;
}

async function resolveDefaultProviderCfg(savedCfg, clientCfg) {
  const merged = {
    ...savedCfg,
    ...(clientCfg && typeof clientCfg === 'object' ? clientCfg : {})
  };
  const status = await getDefaultProviderStatus();
  if (!clientCfg?.baseUrl?.trim() && status.active) {
    merged.baseUrl = status.activeBaseUrl;
  }
  const hasExplicitKey = Boolean(clientCfg?.keysText?.trim());
  const hasSavedKey = Boolean(savedCfg?.keysText?.trim());
  if (hasExplicitKey) {
    merged.keysText = clientCfg.keysText;
  } else if (clientCfg?.clearKeys) {
    merged.keysText = '';
  } else if (hasSavedKey) {
    merged.keysText = savedCfg.keysText;
  } else if (status.activeService === 'go' || (!status.activeService && status.config?.selectedService === 'go')) {
    const autoKey = await getDefaultServiceApiKey('go');
    if (autoKey) merged.keysText = autoKey;
  }
  return merged;
}

async function handleApi(req, res, url) {
  const method = req.method || 'GET';
  const p = url.pathname;

  if (MUTATING_METHODS.has(method) && !isOriginAllowed(req)) {
    return sendJson(res, 403, { error: 'Forbidden origin.' });
  }

  // Settings (never expose raw API keys to the frontend)
  if (p === '/api/settings' && method === 'GET') {
    return sendJson(res, 200, { ...toPublicSettings(await getSettings()), appVersion: APP_VERSION });
  }
  if (p === '/api/settings' && method === 'PUT') {
    return sendJson(res, 200, { ...toPublicSettings(await saveSettings(await readBody(req))), appVersion: APP_VERSION });
  }

  // Default Provider service manager (service/launch_router.sh + upstream auto-update)
  if (p === '/api/default-providers/status' && method === 'GET') {
    return sendJson(res, 200, await getDefaultProviderStatus());
  }
  if (p === '/api/default-providers/config' && method === 'PUT') {
    return sendJson(res, 200, await updateDefaultProviderConfig(await readBody(req)));
  }
  if (p === '/api/default-providers/start' && method === 'POST') {
    const { serviceId } = await readBody(req);
    return sendJson(res, 200, await startDefaultService(serviceId));
  }
  if (p === '/api/default-providers/stop' && method === 'POST') {
    return sendJson(res, 200, await stopAllServices());
  }
  if (p === '/api/default-providers/check' && method === 'POST') {
    return sendJson(res, 200, await checkDefaultProviderUpdates({ force: true }));
  }
  if (p === '/api/default-providers/update' && method === 'POST') {
    const { serviceId } = await readBody(req);
    return sendJson(res, 200, await updateDefaultService(serviceId));
  }
  if (p === '/api/default-providers/cookies' && method === 'POST') {
    const { cookiesText } = await readBody(req);
    return sendJson(res, 200, await saveDefaultProviderCookies(cookiesText));
  }
  if (p === '/api/default-providers/cookies' && method === 'DELETE') {
    return sendJson(res, 200, await clearDefaultProviderCookies());
  }

  // AI helpers (reuse saved keys when client leaves keysText blank)
  if (p === '/api/ai/models' && method === 'POST') {
    const { providerId, config } = await readBody(req);
    const settings = await getSettings();
    const savedCfg = settings.providers[providerId] || {};
    const mergedCfg = providerId === 'default'
      ? await resolveDefaultProviderCfg(savedCfg, config)
      : {
          ...savedCfg,
          ...(config && typeof config === 'object' ? config : {}),
          keysText: config?.keysText?.trim() ? config.keysText : (config?.clearKeys ? '' : savedCfg.keysText)
        };
    const models = await listModels(providerId, mergedCfg);
    return sendJson(res, 200, { models, baseUrl: mergedCfg.baseUrl });
  }
  if (p === '/api/ai/test' && method === 'POST') {
    const { providerId, config } = await readBody(req);
    const saved = await getSettings();
    const pid = providerId || saved.activeProvider;
    const savedCfg = saved.providers[pid] || {};
    const mergedCfg = pid === 'default'
      ? await resolveDefaultProviderCfg(savedCfg, config)
      : {
          ...savedCfg,
          ...(config && typeof config === 'object' ? config : {}),
          keysText: config?.keysText?.trim() ? config.keysText : (config?.clearKeys ? '' : savedCfg.keysText)
        };
    const testSettings = {
      ...saved,
      activeProvider: pid,
      fallbackEnabled: false,
      providers: { ...saved.providers, [pid]: mergedCfg }
    };
    const r = await generateText({
      settings: testSettings,
      messages: [{ role: 'user', content: 'Reply with OK.' }]
    });
    return sendJson(res, 200, { ok: true, provider: r.provider, model: r.model, reply: r.text.slice(0, 80) });
  }

  // Worlds
  if (p === '/api/worlds' && method === 'GET') {
    return sendJson(res, 200, { worlds: await listWorlds() });
  }
  if (p === '/api/worlds/import' && method === 'POST') {
    const body = await readBody(req);
    const world = await importWorld(body);
    return sendJson(res, 201, { world });
  }
  if (p === '/api/worlds' && method === 'POST') {
    return sendJson(res, 201, { world: await saveWorld(await readBody(req)) });
  }
  const worldExportMatch = /^\/api\/worlds\/([^/]+)\/export$/.exec(p);
  if (worldExportMatch && method === 'GET') {
    const exported = await exportWorld(worldExportMatch[1]);
    if (!exported) return sendJson(res, 404, { error: 'World not found.' });
    return sendJsonDownload(res, `${exported.world.title}-world`, exported);
  }
  // Serve local world banner images safely (strict filename + resolved path guard)
  const worldAssetMatch = /^\/api\/assets\/worlds\/([^/]+)$/.exec(p);
  if (worldAssetMatch && method === 'GET') {
    let filename = '';
    try { filename = decodeURIComponent(worldAssetMatch[1]); } catch { return sendJson(res, 400, { error: 'Invalid asset filename.' }); }
    if (!isSafeBannerFilename(filename)) {
      return sendJson(res, 400, { error: 'Invalid asset filename.' });
    }
    const fullPath = path.resolve(WORLD_ASSETS_DIR, filename);
    if (!fullPath.startsWith(WORLD_ASSETS_DIR + path.sep)) {
      return sendJson(res, 403, { error: 'Forbidden.' });
    }
    try {
      const data = await fs.readFile(fullPath);
      const ext = path.extname(filename).toLowerCase();
      const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
      res.writeHead(200, {
        'Content-Type': mimeMap[ext] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache'
      });
      res.end(data);
    } catch {
      sendJson(res, 404, { error: 'Banner not found.' });
    }
    return;
  }

  // Image Generation (Cloudflare Workers AI)
  if (p === '/api/images/models' && method === 'POST') {
    const body = await readBody(req);
    const saved = (await getSettings()).imageGen || {};
    const accountId = String(body.accountId || saved.accountId || '').trim();
    const apiToken = body.clearToken ? '' : (String(body.apiToken || '').trim() || saved.apiToken || '');
    const models = await listCloudflareImageModels({ accountId, apiToken });
    return sendJson(res, 200, { models });
  }
  if (p === '/api/images/test' && method === 'POST') {
    const body = await readBody(req);
    const saved = (await getSettings()).imageGen || {};
    const accountId = String(body.accountId || saved.accountId || '').trim();
    const apiToken = body.clearToken ? '' : (String(body.apiToken || '').trim() || saved.apiToken || '');
    const model = String(body.model || saved.model || '').trim();
    return sendJson(res, 200, await testCloudflareConnection({ accountId, apiToken, model }));
  }

  // Generate a concise English visual banner prompt from world lore using active text AI
  const worldBannerPromptMatch = /^\/api\/worlds\/([^/]+)\/banner\/prompt$/.exec(p);
  if ((p === '/api/worlds/banner/prompt' || worldBannerPromptMatch) && method === 'POST') {
    const body = await readBody(req);
    const settings = await getSettings();
    if (settings.activeProvider === 'default') {
      settings.providers.default = await resolveDefaultProviderCfg(settings.providers.default || {}, null);
    }
    const worlds = await listWorlds();
    const savedWorld = worldBannerPromptMatch ? worlds.find((w) => w.id === worldBannerPromptMatch[1]) : null;
    const docs = Array.isArray(body.docs) && body.docs.length > 0 ? body.docs : (savedWorld?.docs || []);
    const title = String(body.title || savedWorld?.title || 'Story World').trim();
    const desc = String(body.description || savedWorld?.description || '').trim();
    const loreText = docs
      .filter((d) => d && String(d.content || '').trim())
      .map((d) => `## ${String(d.title || 'Notes').trim()}\n${String(d.content).trim()}`)
      .join('\n\n') || desc;

    if (!loreText.trim()) {
      return sendJson(res, 400, { error: 'Add a description or lore notes first.' });
    }

    const result = await generateCleanText({
      settings,
      maxAttempts: 3,
      messages: [
        {
          role: 'system',
          content: 'You are a novelist writing a short setting note. This is a strictly text-only writing assignment. Reply with exactly one plain-text English paragraph (35 to 55 words) describing the physical scenery, architecture, lighting, weather, colors, and atmosphere of this fictional place. Output only the descriptive prose. No title, no quotes, no markdown, no bullet points, no em dashes, and no intro or closing remarks.'
        },
        {
          role: 'user',
          content: `Write one plain English scenery paragraph (text only) for the setting "${title}".\n${desc ? `Overview: ${desc}\n` : ''}\nBackground notes:\n${loreText.slice(0, 10_000)}`
        }
      ],
      sanitize: (raw) => {
        let s = String(raw || '')
          .trim()
          .replace(/^["'“”]+|["'“”]+$/g, '')
          .replace(/^#+\s*/gm, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (!s || looksLikeAiErrorText(s)) return s;
        if (!/no watermark|no text/i.test(s)) {
          s = `${s.replace(/[.]+$/, '')}. Cinematic wide shot, no text, no logos, no watermarks.`;
        }
        return s;
      }
    });
    return sendJson(res, 200, { prompt: result.text, provider: result.provider, model: result.model });
  }

  // Generate and store a local banner image for a world
  const worldBannerMatch = /^\/api\/worlds\/([^/]+)\/banner$/.exec(p);
  if (worldBannerMatch && method === 'POST') {
    const worldId = worldBannerMatch[1];
    const worlds = await listWorlds();
    const world = worlds.find((w) => w.id === worldId);
    if (!world) return sendJson(res, 404, { error: 'World not found.' });

    const body = await readBody(req);
    const savedImg = (await getSettings()).imageGen || {};
    const prompt = String(body.prompt || world.bannerPrompt || '').trim();
    const model = String(body.model || savedImg.model || '').trim();

    const gen = await generateCloudflareBanner({
      accountId: savedImg.accountId,
      apiToken: savedImg.apiToken,
      model,
      prompt
    });

    const filename = await saveWorldBannerFile(world.id, gen.buffer, gen.ext);
    if (world.bannerFile && world.bannerFile !== filename) {
      await deleteWorldBannerFile(world.bannerFile);
    }
    const updated = await saveWorld({
      id: world.id,
      bannerFile: filename,
      bannerPrompt: prompt
    });
    return sendJson(res, 200, {
      world: updated,
      bannerUrl: `/api/assets/worlds/${encodeURIComponent(filename)}?v=${encodeURIComponent(updated.updatedAt)}`,
      model: gen.model
    });
  }
  if (worldBannerMatch && method === 'DELETE') {
    const worldId = worldBannerMatch[1];
    const worlds = await listWorlds();
    const world = worlds.find((w) => w.id === worldId);
    if (!world) return sendJson(res, 404, { error: 'World not found.' });
    if (world.bannerFile) {
      await deleteWorldBannerFile(world.bannerFile);
    }
    const updated = await saveWorld({ id: world.id, bannerFile: '' });
    return sendJson(res, 200, { world: updated });
  }

  // Generate a brief, player-facing description (book-jacket premise) from lore docs
  const worldDescribeMatch = /^\/api\/worlds\/([^/]+)\/describe$/.exec(p);
  if ((p === '/api/worlds/describe' || worldDescribeMatch) && method === 'POST') {
    const body = await readBody(req);
    const settings = await getSettings();
    if (settings.activeProvider === 'default') {
      settings.providers.default = await resolveDefaultProviderCfg(settings.providers.default || {}, null);
    }
    const worlds = await listWorlds();
    const savedWorld = worldDescribeMatch ? worlds.find((w) => w.id === worldDescribeMatch[1]) : null;
    const docs = Array.isArray(body.docs) && body.docs.length > 0
      ? body.docs
      : (savedWorld?.docs || []);
    const title = String(body.title || savedWorld?.title || 'Story World').trim();
    const lang = body.lang === 'id' || settings.lang === 'id' ? 'id' : 'en';
    const fullLore = docs
      .filter((d) => d && String(d.content || '').trim())
      .map((d) => `## ${String(d.title || 'Notes').trim()}\n${String(d.content).trim()}`)
      .join('\n\n') || String(body.lore || savedWorld?.lore || '').trim();

    if (!fullLore) {
      return sendJson(res, 400, { error: 'Add some world lore before generating a description.' });
    }

    // Send a generous slice (top ~12k chars) so huge world bibles still stay fast & grounded
    const loreExcerpt = fullLore.slice(0, 12_000);
    const targetLang = lang === 'id' ? 'Bahasa Indonesia' : 'English';

    const descResult = await generateCleanText({
      settings,
      maxAttempts: 3,
      messages: [
        {
          role: 'system',
          content: `You are a concise book-jacket copywriter writing a strictly text-only blurb. Write a brief premise description of this story world in ${targetLang}. Rules: exactly 1 to 2 sentences (under 45 words total). Plain text only. No headings, no markdown, no bullets, no quotation marks, no meta labels, no em dashes, and no rule dumps or spoilers. Capture only the setting, mood, and central hook so a player immediately understands what kind of world they are stepping into.`
        },
        {
          role: 'user',
          content: `World Title: ${title}\n\nNotes:\n${loreExcerpt}`
        }
      ],
      sanitize: (raw) => String(raw || '')
        .trim()
        .replace(/^["'“”]+|["'“”]+$/g, '')
        .replace(/^#+\s*/gm, '')
        .replace(/\s+/g, ' ')
        .trim()
    });
    const description = descResult.text;
    if (worldDescribeMatch && body.persist === true && savedWorld) {
      const updated = await saveWorld({ id: savedWorld.id, description });
      return sendJson(res, 200, { description: updated.description, world: updated });
    }
    return sendJson(res, 200, { description, provider: descResult.provider, model: descResult.model });
  }

  // Compress World Lore (works on saved world or unsaved draft docs from the modal)
  const worldCompressMatch = /^\/api\/worlds\/([^/]+)\/compress$/.exec(p);
  if ((p === '/api/worlds/compress' || worldCompressMatch) && method === 'POST') {
    const body = await readBody(req);
    const settings = await getSettings();
    if (settings.activeProvider === 'default') {
      settings.providers.default = await resolveDefaultProviderCfg(settings.providers.default || {}, null);
    }
    if (settings.activeProvider === 'default') {
      settings.providers.default = await resolveDefaultProviderCfg(settings.providers.default || {}, null);
    }
    const worlds = await listWorlds();
    const savedWorld = worldCompressMatch ? worlds.find((w) => w.id === worldCompressMatch[1]) : null;
    const docs = Array.isArray(body.docs) && body.docs.length > 0
      ? body.docs
      : (savedWorld?.docs || []);
    const title = String(body.title || savedWorld?.title || 'Story World').trim();
    const fullLore = docs
      .filter((d) => d && String(d.content || '').trim())
      .map((d) => `## ${String(d.title || 'Notes').trim()}\n${String(d.content).trim()}`)
      .join('\n\n') || String(body.lore || savedWorld?.lore || '').trim();

    if (!fullLore) {
      return sendJson(res, 400, { error: 'Add some world lore before compressing.' });
    }

    const r = await generateText({
      settings,
      messages: [
        {
          role: 'system',
          content: 'You are a meticulous world-bible editor. Condense the provided lore documents into a tight, token-efficient reference prompt (~800–1200 words max). Preserve EVERY canonical rule, faction, key location, timeline fact, and named character with their core traits/relationships. Drop fluff and repetition. Use crisp structured bullet points. Output ONLY the compressed lore.'
        },
        {
          role: 'user',
          content: `World Title: ${title}\n\n${fullLore}`
        }
      ]
    });
    const compressedLore = r.text.trim();
    if (!compressedLore || looksLikeAiErrorText(compressedLore)) {
      return sendJson(res, 502, { error: 'AI returned a temporary error instead of a summary. Try again or pick another model.' });
    }
    return sendJson(res, 200, { compressedLore, provider: r.provider, model: r.model });
  }

  const worldMatch = /^\/api\/worlds\/([^/]+)$/.exec(p);
  if (worldMatch && method === 'PUT') {
    const body = await readBody(req);
    return sendJson(res, 200, { world: await saveWorld({ ...body, id: worldMatch[1] }) });
  }
  if (worldMatch && method === 'DELETE') {
    return sendJson(res, 200, await deleteWorld(worldMatch[1]));
  }

  // Sessions
  if (p === '/api/sessions' && method === 'GET') {
    return sendJson(res, 200, { sessions: await listSessions() });
  }
  if (p === '/api/sessions/import' && method === 'POST') {
    const body = await readBody(req);
    const session = await importSession(body?.data || body, body?.worldId);
    return sendJson(res, 201, { session });
  }
  const sessExportMatch = /^\/api\/sessions\/([^/]+)\/export$/.exec(p);
  if (sessExportMatch && method === 'GET') {
    const exported = await exportSession(sessExportMatch[1]);
    if (!exported) return sendJson(res, 404, { error: 'Story not found.' });
    return sendJsonDownload(res, `${exported.story.title}-story`, exported);
  }
  if (p === '/api/sessions' && method === 'POST') {
    const body = await readBody(req);
    const worlds = await listWorlds();
    const world = worlds.find((w) => w.id === body.worldId) || worlds[0];
    if (!world) return sendJson(res, 400, { error: 'Create a world first.' });
    const now = new Date().toISOString();
    const session = await saveSession({
      id: makeId('story'),
      worldId: world.id,
      title: String(body.title || '').trim() || (body.characterName ? `${body.characterName} — ${world.title}` : world.title),
      characterName: String(body.characterName || '').trim(),
      premise: String(body.premise || '').trim(),
      summary: '',
      summarizedCount: 0,
      sceneState: { time: '', location: '', characters: '' },
      messages: [],
      createdAt: now,
      updatedAt: now
    });
    return sendJson(res, 201, { session });
  }

  const sessChatMatch = /^\/api\/sessions\/([^/]+)\/chat$/.exec(p);
  if (sessChatMatch && method === 'POST') {
    const session = await getSession(sessChatMatch[1]);
    if (!session) return sendJson(res, 404, { error: 'Story not found.' });

    const body = await readBody(req);
    const settings = await getSettings();
    if (settings.activeProvider === 'default') {
      settings.providers.default = await resolveDefaultProviderCfg(settings.providers.default || {}, null);
    }
    const worlds = await listWorlds();
    const world = worlds.find((w) => w.id === session.worldId) || null;

    const isRegen = Boolean(body.regenerate);
    const isOpening = Boolean(body.opening);
    const isContinue = Boolean(body.continueFromLast);
    const userText = typeof body.message === 'string' ? body.message.trim() : '';

    if (isRegen) {
      if (session.messages.length > 0 && session.messages[session.messages.length - 1].role === 'assistant') {
        session.messages.pop();
      }
      if (session.summarizedCount > session.messages.length) {
        session.summarizedCount = session.messages.length;
      }
    } else if (!isOpening && !isContinue) {
      if (!userText) return sendJson(res, 400, { error: 'Message cannot be empty.' });
      session.messages.push({
        id: makeId('msg'),
        role: 'user',
        content: userText,
        createdAt: new Date().toISOString()
      });
      await saveSession(session);
    }

    const promptMessages = buildMessages({
      world,
      session,
      lang: settings.lang,
      opening: isOpening
    });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });

    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    let lastThinkingEmit = 0;
    try {
      const result = await streamChat({
        settings,
        messages: promptMessages,
        signal: ac.signal,
        onDelta: (text) => {
          if (!res.writableEnded) sendSse(res, 'text_delta', { text });
        },
        onThinking: () => {
          const now = Date.now();
          if (!res.writableEnded && now - lastThinkingEmit > 450) {
            lastThinkingEmit = now;
            sendSse(res, 'thinking', { active: true });
          }
        },
        onWarning: (w) => {
          if (!res.writableEnded) sendSse(res, 'warning', w);
        }
      });

      if (ac.signal.aborted || res.writableEnded) return;
      const finalText = String(result.text || '').trim();
      if (!finalText) {
        sendSse(res, 'error', { message: 'AI returned an empty reply. Try regenerating or switching models.' });
        res.end();
        return;
      }

      const assistantMsg = {
        id: makeId('msg'),
        role: 'assistant',
        content: finalText,
        createdAt: new Date().toISOString()
      };
      session.messages.push(assistantMsg);
      await saveSession(session);
      sendSse(res, 'done', { session, message: assistantMsg, provider: result.provider, model: result.model });

      // Rolling Auto-Summarize in background (non-blocking)
      maybeSummarize({ session, world, settings })
        .then((sum) => {
          if (sum && !res.writableEnded) {
            sendSse(res, 'summary_updated', sum);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!res.writableEnded) res.end();
        });
    } catch (err) {
      if (!res.writableEnded) {
        sendSse(res, 'error', { message: err?.message || 'AI request failed.' });
        res.end();
      }
    }
    return;
  }

  const sessMsgMatch = /^\/api\/sessions\/([^/]+)\/messages\/([^/]+)$/.exec(p);
  if (sessMsgMatch && method === 'PUT') {
    const session = await getSession(sessMsgMatch[1]);
    if (!session) return sendJson(res, 404, { error: 'Story not found.' });
    const body = await readBody(req);
    const msgIdx = session.messages.findIndex((m) => m.id === sessMsgMatch[2]);
    if (msgIdx === -1) return sendJson(res, 404, { error: 'Message not found.' });
    session.messages[msgIdx].content = String(body.content ?? '');
    if (body.truncateAfter) {
      session.messages = session.messages.slice(0, msgIdx + 1);
      if (session.summarizedCount > session.messages.length) {
        session.summarizedCount = session.messages.length;
      }
    }
    await saveSession(session);
    return sendJson(res, 200, { session });
  }

  const sessLastMatch = /^\/api\/sessions\/([^/]+)\/last$/.exec(p);
  if (sessLastMatch && method === 'DELETE') {
    const session = await getSession(sessLastMatch[1]);
    if (!session) return sendJson(res, 404, { error: 'Story not found.' });
    if (session.messages.length > 0) {
      const removed = session.messages.pop();
      // Undo a full user+assistant turn when deleting the assistant reply
      if (removed.role === 'assistant' && session.messages.length > 0 && session.messages[session.messages.length - 1].role === 'user') {
        session.messages.pop();
      }
      if (session.summarizedCount > session.messages.length) {
        session.summarizedCount = session.messages.length;
      }
      await saveSession(session);
    }
    return sendJson(res, 200, { session });
  }

  const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(p);
  if (sessMatch && method === 'GET') {
    const session = await getSession(sessMatch[1]);
    if (!session) return sendJson(res, 404, { error: 'Story not found.' });
    return sendJson(res, 200, { session });
  }
  if (sessMatch && method === 'PUT') {
    const session = await getSession(sessMatch[1]);
    if (!session) return sendJson(res, 404, { error: 'Story not found.' });
    const body = await readBody(req);
    if (typeof body.title === 'string') session.title = body.title.trim() || session.title;
    if (typeof body.summary === 'string') session.summary = body.summary;
    if (typeof body.characterName === 'string') session.characterName = body.characterName.trim();
    if (typeof body.premise === 'string') session.premise = body.premise.trim();
    if (body.sceneState && typeof body.sceneState === 'object') {
      session.sceneState = {
        time: String(body.sceneState.time || '').trim(),
        location: String(body.sceneState.location || '').trim(),
        characters: String(body.sceneState.characters || '').trim()
      };
    }
    await saveSession(session);
    return sendJson(res, 200, { session });
  }
  if (sessMatch && method === 'DELETE') {
    return sendJson(res, 200, await deleteSession(sessMatch[1]));
  }

  sendJson(res, 404, { error: 'Not found.' });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else {
      await serveStatic(res, url.pathname);
    }
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, { error: err?.message || 'Server error.' });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Gargantuan v${APP_VERSION} running at http://${HOST}:${PORT}`);
  startBackgroundUpdateWatcher();
});
