import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseKeyEntries } from './ai.js';

const DATA_DIR = path.resolve('data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const WORLDS_FILE = path.join(DATA_DIR, 'worlds.json');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');

const writeQueues = new Map();

function enqueueWrite(filePath, fn) {
  const prev = writeQueues.get(filePath) || Promise.resolve();
  const next = prev.then(fn, fn);
  writeQueues.set(filePath, next.catch(() => {}));
  return next;
}

export function maskKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 4) return '••••';
  return `••••${s.slice(-4)}`;
}

export function toPublicSettings(settings) {
  const providers = {};
  for (const [id, cfg] of Object.entries(settings?.providers || {})) {
    const entries = parseKeyEntries(cfg?.keysText || '');
    providers[id] = {
      model: String(cfg?.model || ''),
      baseUrl: String(cfg?.baseUrl || ''),
      hasKey: entries.length > 0,
      keyCount: entries.length,
      maskedKeys: entries.map((e) => ({ label: e.label || '', masked: maskKey(e.key) }))
    };
  }
  return {
    theme: settings?.theme === 'dark' ? 'dark' : 'light',
    lang: settings?.lang === 'id' ? 'id' : 'en',
    activeProvider: settings?.activeProvider || 'groq',
    fallbackEnabled: settings?.fallbackEnabled !== false,
    providers
  };
}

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
      local: { model: 'llama3.2', baseUrl: 'http://localhost:11434/v1', keysText: '' },
      default: { model: 'gemini-3.6-flash', baseUrl: 'http://127.0.0.1:8080/v1', keysText: '' }
    }
  };
}

function sampleWorld() {
  const now = new Date().toISOString();
  const lore = `A quiet coastal harbor wrapped in evening fog, where old brass beacons guide night ferries between misty islands.\n\nLocations:\n- Lantern Pier: Wet timber boardwalk lined with amber oil lamps and a weathered harbor office.\n- The Salt Arch: A sea-carved stone bridge where traders gather after tidefall.\n\nCharacters:\n- Marta Brennan: Sharp-eyed harbor keeper who has logged every ship arrival for twenty years.\n- Thomas Hale: Quiet lighthouse tender who repairs clockwork lenses and hears rumors from every crew.`;
  return {
    id: 'world_lantern_quay',
    title: 'The Lantern Quay',
    description: 'A fog-wrapped harbor town lit by brass beacons, where night ferries carry travelers and quiet rumors between misty islands.',
    lore,
    docs: [{ id: 'doc_main', title: 'World-Building Bible', content: lore }],
    compressedLore: '',
    loreMode: 'full',
    presets: [
      {
        id: 'preset_dock_arrival',
        title: 'Late Ferry Arrival',
        characterName: 'Traveler',
        premise: 'You step off the last night ferry onto Lantern Pier just as the fog bell tolls twice.'
      }
    ],
    style: 'Write vivid, grounded, atmospheric prose in second or third person. Keep pacing calm and responsive to the player. Never speak or act for the player character.',
    createdAt: now,
    updatedAt: now
  };
}

function normalizeDocs(rawWorld) {
  if (Array.isArray(rawWorld?.docs) && rawWorld.docs.length > 0) {
    return rawWorld.docs
      .map((d) => ({
        id: safeId(d?.id) || makeId('doc'),
        title: String(d?.title || '').trim() || 'Untitled Note',
        content: String(d?.content ?? '')
      }));
  }
  const legacyLore = String(rawWorld?.lore ?? '');
  return [{ id: 'doc_main', title: 'World-Building Bible', content: legacyLore }];
}

function normalizePresets(rawPresets) {
  if (!Array.isArray(rawPresets)) return [];
  return rawPresets
    .filter((p) => p && typeof p === 'object' && (String(p.title || '').trim() || String(p.premise || '').trim()))
    .map((p) => ({
      id: safeId(p.id) || makeId('preset'),
      title: String(p.title || '').trim() || 'Scenario',
      characterName: String(p.characterName || '').trim(),
      premise: String(p.premise || '').trim()
    }));
}

function normalizeWorld(raw) {
  const docs = normalizeDocs(raw);
  const joinedLore = docs
    .filter((d) => d.content.trim())
    .map((d) => (docs.length > 1 ? `## ${d.title}\n${d.content}` : d.content))
    .join('\n\n');
  return {
    ...raw,
    title: String(raw?.title || '').trim() || 'Untitled World',
    description: String(raw?.description ?? '').trim(),
    docs,
    lore: joinedLore,
    compressedLore: String(raw?.compressedLore ?? ''),
    loreMode: raw?.loreMode === 'compressed' ? 'compressed' : 'full',
    presets: normalizePresets(raw?.presets),
    style: String(raw?.style ?? '')
  };
}

export function getActiveWorldLore(world) {
  if (!world) return '';
  if (world.loreMode === 'compressed' && world.compressedLore?.trim()) {
    return world.compressedLore.trim();
  }
  if (Array.isArray(world.docs) && world.docs.length > 0) {
    return world.docs
      .filter((d) => d.content && d.content.trim())
      .map((d) => (world.docs.length > 1 ? `## ${d.title}\n${d.content.trim()}` : d.content.trim()))
      .join('\n\n');
  }
  return String(world.lore || '').trim();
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

async function writeJson(filePath, data, { mode = 0o600 } = {}) {
  return enqueueWrite(filePath, async () => {
    await ensureDirs();
    const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode });
      await fs.rename(tmpPath, filePath);
      await fs.chmod(filePath, mode).catch(() => {});
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  });
}

async function tightenSettingsMode() {
  try {
    await fs.chmod(SETTINGS_FILE, 0o600);
  } catch { /* file may not exist yet */ }
}

export async function getSettings() {
  await ensureDirs();
  await tightenSettingsMode();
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
      let nextKeysText = current.providers[key].keysText;
      if (p.clearKeys === true) {
        nextKeysText = '';
      } else if (typeof p.keysText === 'string') {
        if (p.replaceKeys === true) {
          nextKeysText = p.keysText;
        } else if (p.keysText.trim() !== '') {
          nextKeysText = p.keysText;
        }
      }
      next.providers[key] = {
        model: typeof p.model === 'string' ? p.model.trim() : current.providers[key].model,
        baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl.trim() : current.providers[key].baseUrl,
        keysText: nextKeysText
      };
    }
  }

  await writeJson(SETTINGS_FILE, next, { mode: 0o600 });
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
  return data.map(normalizeWorld);
}

export async function saveWorld(worldInput) {
  const worlds = await listWorlds();
  const now = new Date().toISOString();
  const existingIdx = worldInput.id ? worlds.findIndex((w) => w.id === worldInput.id) : -1;

  if (existingIdx >= 0) {
    const prev = worlds[existingIdx];
    const updated = normalizeWorld({
      ...prev,
      title: worldInput.title !== undefined ? worldInput.title : prev.title,
      description: worldInput.description !== undefined ? worldInput.description : prev.description,
      docs: worldInput.docs !== undefined ? worldInput.docs : prev.docs,
      lore: worldInput.lore !== undefined ? worldInput.lore : prev.lore,
      compressedLore: worldInput.compressedLore !== undefined ? worldInput.compressedLore : prev.compressedLore,
      loreMode: worldInput.loreMode !== undefined ? worldInput.loreMode : prev.loreMode,
      presets: worldInput.presets !== undefined ? worldInput.presets : prev.presets,
      style: worldInput.style !== undefined ? worldInput.style : prev.style,
      updatedAt: now
    });
    worlds[existingIdx] = updated;
    await writeJson(WORLDS_FILE, worlds);
    return updated;
  }

  const created = normalizeWorld({
    id: makeId('world'),
    title: worldInput.title,
    description: worldInput.description,
    docs: worldInput.docs,
    lore: worldInput.lore,
    compressedLore: worldInput.compressedLore,
    loreMode: worldInput.loreMode,
    presets: worldInput.presets,
    style: worldInput.style,
    createdAt: now,
    updatedAt: now
  });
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

function normalizeSceneState(raw) {
  return {
    time: String(raw?.time || '').trim(),
    location: String(raw?.location || '').trim(),
    characters: String(raw?.characters || '').trim()
  };
}

export async function saveSession(session) {
  const next = {
    ...session,
    id: safeId(session.id) || makeId('story'),
    summary: typeof session.summary === 'string' ? session.summary : '',
    summarizedCount: Number.isInteger(session.summarizedCount) ? session.summarizedCount : 0,
    sceneState: normalizeSceneState(session.sceneState),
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

export async function exportWorld(worldId) {
  const worlds = await listWorlds();
  const world = worlds.find((w) => w.id === worldId);
  if (!world) return null;
  return {
    format: 'gargantuan-world',
    version: 1,
    exportedAt: new Date().toISOString(),
    world: {
      title: world.title,
      description: world.description || '',
      docs: world.docs,
      compressedLore: world.compressedLore,
      loreMode: world.loreMode,
      presets: world.presets,
      style: world.style
    }
  };
}

export async function importWorld(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid world JSON.');
  }
  const raw = payload.world && typeof payload.world === 'object' ? payload.world : payload;
  if (!raw.title && !raw.lore && !Array.isArray(raw.docs)) {
    throw new Error('JSON does not look like a Gargantuan world.');
  }
  return saveWorld({
    title: raw.title,
    description: raw.description,
    docs: raw.docs,
    lore: raw.lore,
    compressedLore: raw.compressedLore,
    loreMode: raw.loreMode,
    presets: raw.presets,
    style: raw.style
  });
}

export async function exportSession(sessionId) {
  const session = await getSession(sessionId);
  if (!session) return null;
  return {
    format: 'gargantuan-story',
    version: 1,
    exportedAt: new Date().toISOString(),
    story: {
      title: session.title,
      characterName: session.characterName || '',
      premise: session.premise || '',
      summary: session.summary || '',
      summarizedCount: Number.isInteger(session.summarizedCount) ? session.summarizedCount : 0,
      sceneState: normalizeSceneState(session.sceneState),
      messages: Array.isArray(session.messages)
        ? session.messages
            .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
            .map((m) => ({
              id: safeId(m.id) || makeId('msg'),
              role: m.role,
              content: m.content,
              createdAt: typeof m.createdAt === 'string' ? m.createdAt : new Date().toISOString()
            }))
        : []
    }
  };
}

export async function importSession(payload, worldId) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid story JSON.');
  }
  const raw = payload.story && typeof payload.story === 'object' ? payload.story : payload;
  if (!raw.title && !Array.isArray(raw.messages)) {
    throw new Error('JSON does not look like a Gargantuan story.');
  }
  const worlds = await listWorlds();
  const targetWorld = worlds.find((w) => w.id === worldId) || worlds[0];
  if (!targetWorld) throw new Error('Create a world first before importing a story.');

  const messages = Array.isArray(raw.messages)
    ? raw.messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map((m) => ({
          id: makeId('msg'),
          role: m.role,
          content: m.content,
          createdAt: typeof m.createdAt === 'string' ? m.createdAt : new Date().toISOString()
        }))
    : [];
  const now = new Date().toISOString();
  const summarizedCount = Number.isInteger(raw.summarizedCount)
    ? Math.max(0, Math.min(raw.summarizedCount, messages.length))
    : 0;

  return saveSession({
    id: makeId('story'),
    worldId: targetWorld.id,
    title: String(raw.title || '').trim() || `Imported — ${targetWorld.title}`,
    characterName: String(raw.characterName || '').trim(),
    premise: String(raw.premise || '').trim(),
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    summarizedCount,
    sceneState: normalizeSceneState(raw.sceneState),
    messages,
    createdAt: now,
    updatedAt: now
  });
}
