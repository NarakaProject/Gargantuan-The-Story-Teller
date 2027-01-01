import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listModels, generateText, streamChat } from './lib/ai.js';
import { buildMessages, maybeSummarize } from './lib/narrator.js';
import {
  deleteSession,
  deleteWorld,
  getSession,
  getSettings,
  listSessions,
  listWorlds,
  makeId,
  saveSession,
  saveSettings,
  saveWorld
} from './lib/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, 'ui');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4310);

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
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 5 * 1024 * 1024) throw new Error('Request body too large.');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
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

async function handleApi(req, res, url) {
  const method = req.method || 'GET';
  const p = url.pathname;

  // Settings
  if (p === '/api/settings' && method === 'GET') {
    return sendJson(res, 200, await getSettings());
  }
  if (p === '/api/settings' && method === 'PUT') {
    return sendJson(res, 200, await saveSettings(await readBody(req)));
  }

  // AI helpers
  if (p === '/api/ai/models' && method === 'POST') {
    const { providerId, config } = await readBody(req);
    const settings = await getSettings();
    const models = await listModels(providerId, config || settings.providers[providerId]);
    return sendJson(res, 200, { models });
  }
  if (p === '/api/ai/test' && method === 'POST') {
    const { providerId, config } = await readBody(req);
    const saved = await getSettings();
    const testSettings = {
      ...saved,
      activeProvider: providerId || saved.activeProvider,
      fallbackEnabled: false,
      providers: config && providerId
        ? { ...saved.providers, [providerId]: config }
        : saved.providers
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
  if (p === '/api/worlds' && method === 'POST') {
    return sendJson(res, 201, { world: await saveWorld(await readBody(req)) });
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
    const worlds = await listWorlds();
    const world = worlds.find((w) => w.id === session.worldId) || null;

    const isRegen = Boolean(body.regenerate);
    const isOpening = Boolean(body.opening);
    const userText = typeof body.message === 'string' ? body.message.trim() : '';

    if (isRegen) {
      if (session.messages.length > 0 && session.messages[session.messages.length - 1].role === 'assistant') {
        session.messages.pop();
      }
      if (session.summarizedCount > session.messages.length) {
        session.summarizedCount = session.messages.length;
      }
    } else if (!isOpening) {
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
    req.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    try {
      const result = await streamChat({
        settings,
        messages: promptMessages,
        signal: ac.signal,
        onDelta: (text) => sendSse(res, 'text_delta', { text }),
        onWarning: (w) => sendSse(res, 'warning', w)
      });

      const assistantMsg = {
        id: makeId('msg'),
        role: 'assistant',
        content: result.text,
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
    const msg = session.messages.find((m) => m.id === sessMsgMatch[2]);
    if (!msg) return sendJson(res, 404, { error: 'Message not found.' });
    msg.content = String(body.content ?? '');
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
  console.log(`Gargantuan running at http://${HOST}:${PORT}`);
});
