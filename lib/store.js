import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_DIR = path.resolve('data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const WORLDS_FILE = path.join(DATA_DIR, 'worlds.json');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');

export function makeId(prefix = 'id') {
  return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

export function safeId(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

export function defaultSettings() {
  return {
    theme: 'light',
    lang: 'en',
    activeProvider: 'groq',
    fallbackEnabled: true,
    providers: {
      gemini: { model: 'gemini-2.0-flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', keysText: '' },
      groq: { model: 'llama-3.3-70b-versatile', baseUrl: 'https://api.groq.com/openai/v1', keysText: '' },
      openai: { model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1', keysText: '' },
      anthropic: { model: 'claude-3-5-sonnet-20241022', baseUrl: 'https://api.anthropic.com/v1', keysText: '' },
      local: { model: 'llama3.2', baseUrl: 'http://localhost:11434/v1', keysText: '' }
    }
  };
}

function sampleWorld() {
  const now = new Date().toISOString();
  return {
    id: 'world_lantern_quay',
    title: 'The Lantern Quay',
    lore: `A quiet coastal harbor wrapped in evening fog, where old brass beacons guide night ferries between misty islands.\n\nLocations:\n- Lantern Pier: Wet timber boardwalk lined with amber oil lamps and a weathered harbor office.\n- The Salt Arch: A sea-carved stone bridge where traders gather after tidefall.\n\nCharacters:\n- Marta Brennan: Sharp-eyed harbor keeper who has logged every ship arrival for twenty years.\n- Thomas Hale: Quiet lighthouse tender who repairs clockwork lenses and hears rumors from every crew.`,
    style: 'Write vivid, grounded, atmospheric prose in second or third person. Keep pacing calm and responsive to the player. Never speak or act for the player character.',
    createdAt: now,
    updatedAt: now
  };
}

async function ensureDirs() {
  await fs.mkdir(SESSIONS_DIR, { recursive: true });
}

async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(filePath, data) {
  await ensureDirs();
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
}

export async function getSettings() {
  await ensureDirs();
  const defaults = defaultSettings();
  const saved = await readJson(SETTINGS_FILE, null);
  if (!saved || typeof saved !== 'object') return defaults;

  const mergedProviders = { ...defaults.providers };
  if (saved.providers && typeof saved.providers === 'object') {
    for (const key of Object.keys(defaults.providers)) {
      const p = saved.providers[key];
      if (p && typeof p === 'object') {
        mergedProviders[key] = {
          model: typeof p.model === 'string' ? p.model : defaults.providers[key].model,
          baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl : defaults.providers[key].baseUrl,
          keysText: typeof p.keysText === 'string' ? p.keysText : ''
        };
      }
    }
  }

  return {
    theme: saved.theme === 'dark' ? 'dark' : 'light',
    lang: saved.lang === 'id' || saved.uiLanguage === 'id' ? 'id' : 'en',
    activeProvider: mergedProviders[saved.activeProvider] ? saved.activeProvider : defaults.activeProvider,
    fallbackEnabled: saved.fallbackEnabled !== false,
    providers: mergedProviders
  };
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = {
    theme: patch?.theme === 'dark' ? 'dark' : (patch?.theme === 'light' ? 'light' : current.theme),
    lang: patch?.lang === 'id' ? 'id' : (patch?.lang === 'en' ? 'en' : current.lang),
    activeProvider: current.providers[patch?.activeProvider] ? patch.activeProvider : current.activeProvider,
    fallbackEnabled: typeof patch?.fallbackEnabled === 'boolean' ? patch.fallbackEnabled : current.fallbackEnabled,
    providers: { ...current.providers }
  };

  if (patch?.providers && typeof patch.providers === 'object') {
    for (const key of Object.keys(current.providers)) {
      const p = patch.providers[key];
      if (!p || typeof p !== 'object') continue;
      next.providers[key] = {
        model: typeof p.model === 'string' ? p.model.trim() : current.providers[key].model,
        baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl.trim() : current.providers[key].baseUrl,
        keysText: typeof p.keysText === 'string' ? p.keysText : current.providers[key].keysText
      };
    }
  }

  await writeJson(SETTINGS_FILE, next);
  return next;
}

export async function listWorlds() {
  await ensureDirs();
  const data = await readJson(WORLDS_FILE, null);
  if (!Array.isArray(data)) {
    const initial = [sampleWorld()];
    await writeJson(WORLDS_FILE, initial);
    return initial;
  }
  return data;
}

export async function saveWorld(worldInput) {
  const worlds = await listWorlds();
  const now = new Date().toISOString();
  const existingIdx = worldInput.id ? worlds.findIndex((w) => w.id === worldInput.id) : -1;

  if (existingIdx >= 0) {
    const updated = {
      ...worlds[existingIdx],
      title: String(worldInput.title || '').trim() || 'Untitled World',
      lore: String(worldInput.lore ?? ''),
      style: String(worldInput.style ?? ''),
      updatedAt: now
    };
    worlds[existingIdx] = updated;
    await writeJson(WORLDS_FILE, worlds);
    return updated;
  }

  const created = {
    id: makeId('world'),
    title: String(worldInput.title || '').trim() || 'Untitled World',
    lore: String(worldInput.lore ?? ''),
    style: String(worldInput.style ?? ''),
    createdAt: now,
    updatedAt: now
  };
  worlds.unshift(created);
  await writeJson(WORLDS_FILE, worlds);
  return created;
}

export async function deleteWorld(worldId) {
  const worlds = await listWorlds();
  const next = worlds.filter((w) => w.id !== worldId);
  await writeJson(WORLDS_FILE, next);

  // Also remove sessions belonging to this world
  const sessions = await listSessions();
  for (const s of sessions) {
    if (s.worldId === worldId) {
      await deleteSession(s.id);
    }
  }
  return { ok: true };
}

function sessionPath(id) {
  return path.join(SESSIONS_DIR, `${safeId(id)}.json`);
}

export async function listSessions() {
  await ensureDirs();
  const entries = await fs.readdir(SESSIONS_DIR, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const data = await readJson(path.join(SESSIONS_DIR, entry.name), null);
    if (!data || !data.id) continue;
    out.push({
      id: data.id,
      worldId: data.worldId,
      title: data.title,
      characterName: data.characterName || '',
      messageCount: Array.isArray(data.messages) ? data.messages.length : 0,
      updatedAt: data.updatedAt || data.createdAt
    });
  }
  out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return out;
}

export async function getSession(id) {
  const sid = safeId(id);
  if (!sid) return null;
  return readJson(sessionPath(sid), null);
}

export async function saveSession(session) {
  const next = {
    ...session,
    id: safeId(session.id) || makeId('story'),
    summary: typeof session.summary === 'string' ? session.summary : '',
    summarizedCount: Number.isInteger(session.summarizedCount) ? session.summarizedCount : 0,
    messages: Array.isArray(session.messages) ? session.messages : [],
    updatedAt: new Date().toISOString()
  };
  await writeJson(sessionPath(next.id), next);
  return next;
}

export async function deleteSession(id) {
  const sid = safeId(id);
  if (!sid) return { ok: false };
  await fs.unlink(sessionPath(sid)).catch(() => {});
  return { ok: true };
}
