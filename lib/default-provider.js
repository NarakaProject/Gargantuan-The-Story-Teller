import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ROOT_DIR = path.resolve('.');
const SERVICE_DIR = path.join(ROOT_DIR, 'service');
const WORK_DIR = path.join(SERVICE_DIR, '.workspace');
const LOG_DIR = path.join(WORK_DIR, 'logs');
const PID_DIR = path.join(WORK_DIR, 'pids');
const ROUTER_SCRIPT = path.join(SERVICE_DIR, 'launch_router.sh');
const BRIDGE_SCRIPT = path.join(ROOT_DIR, 'lib', 'gemini-api-bridge.py');
const STATE_FILE = path.resolve('data', 'default-providers.json');
const COOKIES_STATE_FILE = path.resolve('data', 'gemini-cookies.json');

const ROUTER_HOST = '127.0.0.1';
const ROUTER_PORT = 8080;
const MANAGED_PORTS = [8080, 8081, 8082, 8083, 8084];
const CHECK_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const MAX_DOWNLOAD_BYTES = 80 * 1024 * 1024;
const PRESERVE_NAMES = new Set(['data', 'config.json', 'cookies.json', 'cookies.txt', '.env']);

export const DEFAULT_SERVICES = [
  {
    id: 'go',
    label: 'gemini-web2api-go',
    dirName: 'gemini-web2api-go-main',
    repo: 'zexadev/gemini-web2api-go',
    httpCapable: true,
    defaultPort: 8083,
    kind: 'go',
    venvName: null
  },
  {
    id: 'py',
    label: 'gemini-web2api (Python)',
    dirName: 'gemini-web2api-main',
    repo: 'Sophomoresty/gemini-web2api',
    httpCapable: true,
    defaultPort: 8081,
    kind: 'python-web',
    venvName: 'venv-web2api'
  },
  {
    id: 'cli',
    label: 'Gemini-API (Python Bridge)',
    dirName: 'Gemini-API-master',
    repo: 'HanaokaYuzu/Gemini-API',
    httpCapable: true,
    defaultPort: 8080,
    kind: 'python-bridge',
    venvName: 'venv-gemini-api'
  }
];

const updateInFlight = new Set();
let checkInFlight = false;

function defaultConfig() {
  return {
    selectedService: 'py',
    autoCheck: true,
    autoUpdate: false,
    lastCheckedAt: null,
    repos: {
      go: { installedSha: null, installedTag: null, latestSha: null, latestTag: null, updateAvailable: false, checkedAt: null, lastUpdatedAt: null, lastError: null, binaryNote: null },
      py: { installedSha: null, installedTag: null, latestSha: null, latestTag: null, updateAvailable: false, checkedAt: null, lastUpdatedAt: null, lastError: null, binaryNote: null },
      cli: { installedSha: null, installedTag: null, latestSha: null, latestTag: null, updateAvailable: false, checkedAt: null, lastUpdatedAt: null, lastError: null, binaryNote: null }
    }
  };
}

async function readState() {
  const base = defaultConfig();
  try {
    const raw = JSON.parse(await fs.readFile(STATE_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') return base;
    const repos = { ...base.repos };
    for (const svc of DEFAULT_SERVICES) {
      if (raw.repos?.[svc.id] && typeof raw.repos[svc.id] === 'object') {
        repos[svc.id] = { ...base.repos[svc.id], ...raw.repos[svc.id] };
      }
    }
    return {
      selectedService: DEFAULT_SERVICES.some((s) => s.id === raw.selectedService) ? raw.selectedService : base.selectedService,
      autoCheck: raw.autoCheck !== false,
      autoUpdate: Boolean(raw.autoUpdate),
      lastCheckedAt: typeof raw.lastCheckedAt === 'string' ? raw.lastCheckedAt : null,
      repos
    };
  } catch {
    return base;
  }
}

async function writeState(state) {
  await fs.mkdir(path.dirname(STATE_FILE), { recursive: true });
  const tmpPath = `${STATE_FILE}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmpPath, STATE_FILE);
    await fs.chmod(STATE_FILE, 0o600).catch(() => {});
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
  return state;
}

export async function updateDefaultProviderConfig(patch) {
  const cur = await readState();
  const next = {
    ...cur,
    selectedService: DEFAULT_SERVICES.some((s) => s.id === patch?.selectedService)
      ? patch.selectedService
      : cur.selectedService,
    autoCheck: typeof patch?.autoCheck === 'boolean' ? patch.autoCheck : cur.autoCheck,
    autoUpdate: typeof patch?.autoUpdate === 'boolean' ? patch.autoUpdate : cur.autoUpdate
  };
  await writeState(next);
  return getDefaultProviderStatus();
}

function getLanIp() {
  const nets = os.networkInterfaces();
  let fallback = null;
  for (const entries of Object.values(nets)) {
    for (const addr of entries || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue;
      if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(addr.address)) return addr.address;
      if (!fallback) fallback = addr.address;
    }
  }
  return fallback || ROUTER_HOST;
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function listListeningPorts() {
  const results = [];
  try {
    const portArg = MANAGED_PORTS.join(',');
    const { stdout } = await execFileAsync('lsof', ['-nP', `-iTCP:${portArg}`, '-sTCP:LISTEN', '-Fpcn'], { timeout: 3000 });
    let pid = null;
    let command = '';
    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue;
      const tag = line[0];
      const val = line.slice(1);
      if (tag === 'p') {
        pid = Number(val);
        command = '';
      } else if (tag === 'c') {
        command = val;
      } else if (tag === 'n' && pid) {
        const m = /:(\d+)$/.exec(val);
        if (m) {
          const port = Number(m[1]);
          if (MANAGED_PORTS.includes(port) && !results.some((r) => r.port === port && r.pid === pid)) {
            results.push({ port, pid, command });
          }
        }
      }
    }
  } catch {
    // lsof exits 1 when no matching sockets are found
  }
  results.sort((a, b) => a.port - b.port);
  return results;
}

async function probeRouterHealth() {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1200);
  try {
    const res = await fetch(`http://${ROUTER_HOST}:${ROUTER_PORT}/health`, { signal: ac.signal });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    return json && json.status === 'ok' ? json : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function killPidSafely(pid, sig = 'SIGTERM') {
  if (!isPidAlive(pid) || pid === process.pid) return;
  try {
    process.kill(pid, sig);
  } catch { /* already exited */ }
}

async function readPidFile(filePath) {
  try {
    const raw = (await fs.readFile(filePath, 'utf8')).trim();
    const n = Number(raw);
    return Number.isInteger(n) && n > 1 ? n : null;
  } catch {
    return null;
  }
}

export async function stopAllServices() {
  // 1. Stop PID files recorded in service/.workspace/pids
  const pidFiles = await fs.readdir(PID_DIR).catch(() => []);
  const trackedPids = [];
  for (const name of pidFiles) {
    if (!name.endsWith('.pid')) continue;
    const full = path.join(PID_DIR, name);
    const pid = await readPidFile(full);
    if (pid) trackedPids.push(pid);
    await fs.unlink(full).catch(() => {});
  }
  for (const pid of trackedPids) await killPidSafely(pid, 'SIGTERM');

  // 2. Kill known listeners strictly on managed ports (8080-8083; never 4310)
  let listeners = await listListeningPorts();
  for (const l of listeners) await killPidSafely(l.pid, 'SIGTERM');

  if (trackedPids.length > 0 || listeners.length > 0) {
    await sleep(650);
  }

  // 3. Force-kill any stubborn survivor on managed ports
  listeners = await listListeningPorts();
  for (const l of listeners) await killPidSafely(l.pid, 'SIGKILL');

  // 4. Clean stray workspace processes (ensure zero leftover competing service)
  await execFileAsync('pkill', ['-f', path.join(WORK_DIR, 'gemini-web2api-go')]).catch(() => {});
  await execFileAsync('pkill', ['-f', path.join(WORK_DIR, 'venv-web2api', 'bin', 'python')]).catch(() => {});
  await execFileAsync('pkill', ['-f', 'gemini-api-bridge.py']).catch(() => {});

  return getDefaultProviderStatus();
}

export function parseGeminiCookies(rawInput) {
  let raw = String(rawInput || '').trim();
  if (!raw) throw new Error('Paste your Gemini cookie string or JSON first.');
  // Strip optional leading `Cookie:` header label
  raw = raw.replace(/^cookie:\s*/i, '').trim();

  const map = {};
  const addPair = (k, v) => {
    const key = String(k || '').trim();
    const val = String(v ?? '').trim();
    if (!key || !val) return;
    if (/^["'](.*)["']$/.test(val)) {
      map[key] = val.slice(1, -1);
    } else {
      map[key] = val;
    }
  };

  if (raw.startsWith('[') || raw.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Cookie JSON is invalid. Check your pasted text and try again.');
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === 'object' && item.name && item.value !== undefined) {
          addPair(item.name, item.value);
        }
      }
    } else if (parsed && typeof parsed === 'object') {
      if (typeof parsed.cookie === 'string' && parsed.cookie.trim()) {
        for (const part of parsed.cookie.split(';')) {
          const eq = part.indexOf('=');
          if (eq > 0) addPair(part.slice(0, eq), part.slice(eq + 1));
        }
        if (typeof parsed.sapisid === 'string' && parsed.sapisid.trim() && !map.SAPISID) {
          addPair('SAPISID', parsed.sapisid);
        }
      } else {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' || typeof v === 'number') addPair(k, v);
        }
      }
    }
  } else if (raw.includes(';') && raw.includes('=')) {
    for (const part of raw.replace(/\r?\n/g, ';').split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) addPair(part.slice(0, eq), part.slice(eq + 1));
    }
  } else {
    // Support newline-separated KEY=VALUE entries
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) addPair(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }

  const names = Object.keys(map);
  if (names.length === 0) {
    throw new Error('No cookies detected. Paste a Cookie header string or JSON from gemini.google.com.');
  }

  const cookieString = names.map((k) => `${k}=${map[k]}`).join('; ');
  const sapisid = map.SAPISID || '';
  const hasPsid = Boolean(map['__Secure-1PSID']);
  const hasPsidTs = Boolean(map['__Secure-1PSIDTS']);
  const hasSapisid = Boolean(sapisid);

  if (!hasPsid && !hasSapisid) {
    throw new Error('Missing __Secure-1PSID or SAPISID. Make sure you copied cookies while signed in to gemini.google.com.');
  }

  return {
    cookieMap: map,
    cookieString,
    sapisid,
    cookieCount: names.length,
    hasPsid,
    hasPsidTs,
    hasSapisid
  };
}

export async function getCookiesStatus() {
  try {
    const raw = JSON.parse(await fs.readFile(COOKIES_STATE_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.cookieMap) {
      return { hasCookies: false, cookieCount: 0, hasPsid: false, hasPsidTs: false, hasSapisid: false, updatedAt: null };
    }
    const map = raw.cookieMap;
    return {
      hasCookies: Object.keys(map).length > 0,
      cookieCount: Object.keys(map).length,
      hasPsid: Boolean(map['__Secure-1PSID']),
      hasPsidTs: Boolean(map['__Secure-1PSIDTS']),
      hasSapisid: Boolean(map.SAPISID),
      updatedAt: raw.updatedAt || null
    };
  } catch {
    return { hasCookies: false, cookieCount: 0, hasPsid: false, hasPsidTs: false, hasSapisid: false, updatedAt: null };
  }
}

async function syncCookiesToGoDb(cookieString) {
  const dbPath = path.join(SERVICE_DIR, 'gemini-web2api-go-main', 'data', 'gemini.db');
  if (!(await exists(dbPath))) return;
  const py = [
    'import sqlite3, sys, time',
    'db, cookie = sys.argv[1], sys.argv[2]',
    'con = sqlite3.connect(db)',
    'now = int(time.time())',
    'row = con.execute("SELECT id FROM accounts WHERE label=? LIMIT 1", ("gargantuan",)).fetchone()',
    'if cookie:',
    '  if row: con.execute("UPDATE accounts SET cookie=?, status=\'enabled\', fail_count=0, last_error=\'\' WHERE id=?", (cookie, row[0]))',
    '  else: con.execute("INSERT INTO accounts (label, cookie, status, note, created_at) VALUES (?, ?, \'enabled\', \'Synced from Gargantuan\', ?)", ("gargantuan", cookie, now))',
    'else:',
    '  if row: con.execute("DELETE FROM accounts WHERE id=?", (row[0],))',
    'con.commit(); con.close()'
  ].join('\n');
  await execFileAsync('python3', ['-c', py, dbPath, cookieString], { timeout: 5000 });
}

export async function saveDefaultProviderCookies(rawInput) {
  const parsed = parseGeminiCookies(rawInput);
  const now = new Date().toISOString();

  // 1. Private master copy in data/gemini-cookies.json (mode 0600, gitignored)
  await fs.mkdir(path.dirname(COOKIES_STATE_FILE), { recursive: true });
  const tmpState = `${COOKIES_STATE_FILE}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmpState, JSON.stringify({
    cookieString: parsed.cookieString,
    cookieMap: parsed.cookieMap,
    sapisid: parsed.sapisid,
    updatedAt: now
  }, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmpState, COOKIES_STATE_FILE);
  await fs.chmod(COOKIES_STATE_FILE, 0o600).catch(() => {});

  // 2. Sync to gemini-web2api-go (cookies.txt + accounts table in gemini.db)
  const goDir = path.join(SERVICE_DIR, 'gemini-web2api-go-main');
  if (await exists(goDir)) {
    const goDataDir = path.join(goDir, 'data');
    await fs.mkdir(goDataDir, { recursive: true });
    const goCookieFile = path.join(goDataDir, 'cookies.txt');
    await fs.writeFile(goCookieFile, parsed.cookieString, { encoding: 'utf8', mode: 0o600 });
    await syncCookiesToGoDb(parsed.cookieString).catch(() => {});
  }

  // 3. Sync to gemini-web2api (Python) (cookies.txt + config.json cookie_file)
  const pyDir = path.join(SERVICE_DIR, 'gemini-web2api-main');
  if (await exists(pyDir)) {
    const pyCookieFile = path.join(pyDir, 'cookies.txt');
    await fs.writeFile(pyCookieFile, parsed.cookieString, { encoding: 'utf8', mode: 0o600 });
    const cfgPath = path.join(pyDir, 'config.json');
    let cfg = {};
    try {
      cfg = JSON.parse(await fs.readFile(cfgPath, 'utf8'));
    } catch {
      try {
        cfg = JSON.parse(await fs.readFile(path.join(pyDir, 'config.example.json'), 'utf8'));
      } catch { cfg = { port: 8081, host: '0.0.0.0' }; }
    }
    cfg.cookie_file = './cookies.txt';
    await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
  }

  // 4. Sync to Gemini-API (Python Bridge) (cookies.json dict)
  const cliDir = path.join(SERVICE_DIR, 'Gemini-API-master');
  if (await exists(cliDir)) {
    const cliCookieFile = path.join(cliDir, 'cookies.json');
    await fs.writeFile(cliCookieFile, JSON.stringify(parsed.cookieMap, null, 2), { encoding: 'utf8', mode: 0o600 });
  }

  return getDefaultProviderStatus();
}

export async function clearDefaultProviderCookies() {
  await fs.rm(COOKIES_STATE_FILE, { force: true }).catch(() => {});
  await fs.rm(path.join(SERVICE_DIR, 'gemini-web2api-go-main', 'data', 'cookies.txt'), { force: true }).catch(() => {});
  await syncCookiesToGoDb('').catch(() => {});

  const pyDir = path.join(SERVICE_DIR, 'gemini-web2api-main');
  await fs.rm(path.join(pyDir, 'cookies.txt'), { force: true }).catch(() => {});
  const pyCfgPath = path.join(pyDir, 'config.json');
  if (await exists(pyCfgPath)) {
    try {
      const cfg = JSON.parse(await fs.readFile(pyCfgPath, 'utf8'));
      cfg.cookie_file = null;
      await fs.writeFile(pyCfgPath, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch { /* ignore */ }
  }

  await fs.rm(path.join(SERVICE_DIR, 'Gemini-API-master', 'cookies.json'), { force: true }).catch(() => {});
  return getDefaultProviderStatus();
}

export async function getDefaultServiceApiKey(serviceId) {
  if (serviceId !== 'go') return '';
  const dbPath = path.join(SERVICE_DIR, 'gemini-web2api-go-main', 'data', 'gemini.db');
  if (!(await exists(dbPath))) return '';
  try {
    const py = [
      'import sqlite3, sys',
      'con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)',
      'row = con.execute("SELECT v FROM kv WHERE k=\'api_key\' LIMIT 1").fetchone()',
      'print(row[0] if row and row[0] else "", end="")',
      'con.close()'
    ].join('; ');
    const { stdout } = await execFileAsync('python3', ['-c', py, dbPath], { timeout: 3000 });
    return String(stdout || '').trim();
  } catch {
    return '';
  }
}

function inferActiveService(health, listeners) {
  if (health?.backend === 'gemini-api-bridge') return 'cli';
  if (health?.target) {
    if (health.target.includes(':8083')) return 'go';
    if (health.target.includes(':8081') || health.target.includes(':8082')) return 'py';
  }
  if (listeners.some((l) => l.port === 8083)) return 'go';
  if (listeners.some((l) => l.port === 8081 || l.port === 8082)) return 'py';
  return null;
}

export async function getDefaultProviderStatus() {
  const [state, listeners, health, goBinExists, scriptExists, cookiesStatus] = await Promise.all([
    readState(),
    listListeningPorts(),
    probeRouterHealth(),
    exists(path.join(WORK_DIR, 'gemini-web2api-go')),
    exists(ROUTER_SCRIPT),
    getCookiesStatus()
  ]);

  const activeService = inferActiveService(health, listeners);
  const routerRunning = Boolean(health) || listeners.some((l) => l.port === ROUTER_PORT);
  const lanIp = getLanIp();
  const autoKeyAvailable = activeService === 'go' ? Boolean(await getDefaultServiceApiKey('go')) : false;

  let activeBaseUrl = `http://${ROUTER_HOST}:${ROUTER_PORT}/v1`;
  if (routerRunning) {
    activeBaseUrl = `http://${ROUTER_HOST}:${ROUTER_PORT}/v1`;
  } else {
    const backend = listeners.find((l) => l.port === 8083 || l.port === 8081 || l.port === 8082);
    if (backend) activeBaseUrl = `http://${ROUTER_HOST}:${backend.port}/v1`;
  }

  const services = await Promise.all(
    DEFAULT_SERVICES.map(async (svc) => {
      const dirExists = await exists(path.join(SERVICE_DIR, svc.dirName));
      const venvExists = svc.venvName ? await exists(path.join(WORK_DIR, svc.venvName, 'bin', 'python')) : false;
      const ready = svc.kind === 'go'
        ? dirExists && goBinExists
        : dirExists && (venvExists || await exists(path.join(SERVICE_DIR, svc.dirName)));
      return {
        id: svc.id,
        label: svc.label,
        repo: svc.repo,
        repoUrl: `https://github.com/${svc.repo}`,
        httpCapable: svc.httpCapable,
        defaultPort: svc.defaultPort,
        dirExists,
        ready,
        binaryReady: svc.kind === 'go' ? goBinExists : true,
        updating: updateInFlight.has(svc.id),
        repoState: state.repos[svc.id]
      };
    })
  );

  return {
    serviceDirExists: await exists(SERVICE_DIR),
    scriptExists,
    active: Boolean(routerRunning || activeService),
    activeService,
    autoKeyAvailable,
    cookiesStatus,
    routerRunning,
    routerTarget: health?.target || null,
    localUrl: `http://${ROUTER_HOST}:${ROUTER_PORT}/v1`,
    lanUrl: `http://${lanIp}:${ROUTER_PORT}/v1`,
    activeBaseUrl,
    lanIp,
    managedPorts: MANAGED_PORTS,
    listeners,
    checking: checkInFlight,
    config: {
      selectedService: state.selectedService,
      autoCheck: state.autoCheck,
      autoUpdate: state.autoUpdate,
      lastCheckedAt: state.lastCheckedAt
    },
    services
  };
}

export async function startDefaultService(serviceId) {
  const svc = DEFAULT_SERVICES.find((s) => s.id === serviceId);
  if (!svc) throw new Error('Unknown default provider service.');
  if (!svc.httpCapable) {
    throw new Error(`${svc.label} has no HTTP /v1 server.`);
  }
  if (!(await exists(path.join(SERVICE_DIR, svc.dirName)))) {
    throw new Error(`Folder service/${svc.dirName} is missing.`);
  }
  if (svc.id === 'go' && !(await exists(path.join(WORK_DIR, 'gemini-web2api-go')))) {
    throw new Error('Prebuilt binary service/.workspace/gemini-web2api-go not found. Click Update or choose another service.');
  }
  if (svc.kind === 'python-bridge' && !(await exists(BRIDGE_SCRIPT))) {
    throw new Error('Bridge script lib/gemini-api-bridge.py not found.');
  }
  if (svc.kind !== 'python-bridge' && !(await exists(ROUTER_SCRIPT))) {
    throw new Error('service/launch_router.sh not found.');
  }

  // Save selection & enforce strict single-service mode (clear ALL managed ports 8080-8084 first)
  const cur = await readState();
  cur.selectedService = svc.id;
  await writeState(cur);
  await stopAllServices();

  await fs.mkdir(LOG_DIR, { recursive: true });
  await fs.mkdir(PID_DIR, { recursive: true });

  let child;
  let logFile;

  if (svc.kind === 'python-bridge') {
    const venvDir = path.join(WORK_DIR, svc.venvName);
    const venvPy = path.join(venvDir, 'bin', 'python');
    if (!(await exists(venvPy))) {
      await execFileAsync('python3', ['-m', 'venv', venvDir], { timeout: 60_000 });
    }
    // Ensure required Gemini-API dependencies are installed inside THIS venv
    // (always invoke `venvPy -m pip`, never `bin/pip` which breaks if the folder was moved/renamed)
    try {
      await execFileAsync(venvPy, ['-c', 'import curl_cffi, loguru, orjson, pydantic'], { timeout: 10_000 });
    } catch {
      const { stderr, stdout } = await execFileAsync(
        venvPy,
        ['-m', 'pip', 'install', '-q', 'curl-cffi', 'loguru', 'orjson', 'pydantic'],
        { timeout: 180_000 }
      ).catch((err) => {
        throw new Error(`Failed to install Gemini-API Python dependencies: ${err.stderr || err.stdout || err.message}`);
      });
      // Re-verify imports inside THIS venv immediately after install
      await execFileAsync(venvPy, ['-c', 'import curl_cffi, loguru, orjson, pydantic'], { timeout: 10_000 }).catch((err) => {
        throw new Error(`Dependencies missing after pip install: ${stderr || stdout || err.message}`);
      });
    }

    logFile = path.join(LOG_DIR, 'gemini_api_bridge.log');
    const logFd = await fs.open(logFile, 'w');
    child = spawn(venvPy, [BRIDGE_SCRIPT], {
      cwd: path.join(SERVICE_DIR, svc.dirName),
      detached: true,
      stdio: ['ignore', logFd.fd, logFd.fd],
      env: {
        ...process.env,
        HOST: ROUTER_HOST,
        PORT: String(ROUTER_PORT),
        GEMINI_API_DIR: path.join(SERVICE_DIR, svc.dirName)
      }
    });
    await fs.writeFile(path.join(PID_DIR, 'gemini_api_bridge.pid'), String(child.pid), 'utf8').catch(() => {});
    child.unref();
    await logFd.close().catch(() => {});
  } else {
    logFile = path.join(LOG_DIR, 'router-managed.log');
    const logFd = await fs.open(logFile, 'w');
    child = spawn('bash', [ROUTER_SCRIPT, svc.id], {
      cwd: SERVICE_DIR,
      detached: true,
      stdio: ['ignore', logFd.fd, logFd.fd],
      env: {
        ...process.env,
        ROUTER_HOST,
        ROUTER_PORT: String(ROUTER_PORT),
        GO_PORT: '8083',
        PY_WEB_PORT: '8082'
      }
    });
    await fs.writeFile(path.join(PID_DIR, 'router.pid'), String(child.pid), 'utf8').catch(() => {});
    child.unref();
    await logFd.close().catch(() => {});
  }

  // Wait up to 16s for router health or backend listener
  let healthy = false;
  for (let i = 0; i < 32; i += 1) {
    await sleep(500);
    const h = await probeRouterHealth();
    if (h) {
      healthy = true;
      break;
    }
    if (!isPidAlive(child.pid)) break;
  }

  const status = await getDefaultProviderStatus();
  if (!healthy && !status.active) {
    const logTail = await fs.readFile(logFile, 'utf8').then((s) => s.slice(-400).trim()).catch(() => '');
    throw new Error(`Service failed to start on ${ROUTER_HOST}:${ROUTER_PORT}.${logTail ? ` ${logTail}` : ''}`);
  }
  return status;
}

async function fetchJsonWithTimeout(url, timeoutMs = 10_000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Gargantuan-StoryTeller'
      }
    });
    if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function pickGoBinaryAsset(assets) {
  if (!Array.isArray(assets)) return null;
  const plat = process.platform === 'darwin' ? 'darwin' : (process.platform === 'linux' ? 'linux' : process.platform);
  const archTokens = process.arch === 'arm64'
    ? ['arm64', 'aarch64']
    : ['amd64', 'x86_64', 'x64'];

  const lower = (s) => String(s || '').toLowerCase();
  return assets.find((a) => {
    const name = lower(a?.name);
    if (!name.includes(plat) && !(plat === 'darwin' && name.includes('mac'))) return false;
    if (!archTokens.some((tok) => name.includes(tok))) return false;
    return !name.endsWith('.sha256') && !name.endsWith('.txt') && !name.endsWith('.md');
  }) || null;
}

async function downloadFile(url, destPath, timeoutMs = 60_000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      redirect: 'follow',
      headers: { 'User-Agent': 'Gargantuan-StoryTeller' }
    });
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    const reader = res.body.getReader();
    const fh = await fs.open(destPath, 'w');
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_DOWNLOAD_BYTES) {
          throw new Error('Downloaded archive exceeded safety limit.');
        }
        await fh.write(value);
      }
    } finally {
      await fh.close();
      reader.releaseLock?.();
    }
    return total;
  } finally {
    clearTimeout(timer);
  }
}

async function copyPreservedEntries(fromDir, toDir) {
  const entries = await fs.readdir(fromDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const keep = PRESERVE_NAMES.has(entry.name) || entry.name.endsWith('.db') || entry.name.endsWith('.db-wal') || entry.name.endsWith('.db-shm');
    if (!keep) continue;
    const src = path.join(fromDir, entry.name);
    const dst = path.join(toDir, entry.name);
    await fs.rm(dst, { recursive: true, force: true }).catch(() => {});
    await fs.cp(src, dst, { recursive: true });
  }
}

export async function updateDefaultService(serviceId) {
  if (serviceId === 'all') {
    for (const svc of DEFAULT_SERVICES) {
      await updateDefaultService(svc.id);
    }
    return getDefaultProviderStatus();
  }

  const svc = DEFAULT_SERVICES.find((s) => s.id === serviceId);
  if (!svc) throw new Error('Unknown service.');
  if (updateInFlight.has(svc.id)) throw new Error(`Update already running for ${svc.label}.`);

  updateInFlight.add(svc.id);
  const statusBefore = await getDefaultProviderStatus();
  const wasRunning = statusBefore.activeService === svc.id;
  const tmpRoot = path.join(WORK_DIR, `tmp-upd-${svc.id}-${crypto.randomUUID().slice(0, 8)}`);

  try {
    await fs.mkdir(tmpRoot, { recursive: true });
    const commitInfo = await fetchJsonWithTimeout(`https://api.github.com/repos/${svc.repo}/commits/HEAD`);
    const latestSha = String(commitInfo?.sha || '').slice(0, 40);
    let latestTag = null;
    let goAsset = null;

    if (svc.kind === 'go') {
      try {
        const rel = await fetchJsonWithTimeout(`https://api.github.com/repos/${svc.repo}/releases/latest`);
        latestTag = rel?.tag_name || null;
        goAsset = pickGoBinaryAsset(rel?.assets);
      } catch { /* release check optional */ }
    }

    if (wasRunning) {
      await stopAllServices();
    }

    // 1. Download and extract source tarball
    const tarPath = path.join(tmpRoot, 'src.tar.gz');
    const extractDir = path.join(tmpRoot, 'extracted');
    await fs.mkdir(extractDir, { recursive: true });
    await downloadFile(`https://api.github.com/repos/${svc.repo}/tarball/HEAD`, tarPath);
    await execFileAsync('tar', ['-xzf', tarPath, '-C', extractDir], { timeout: 60_000 });

    const topEntries = (await fs.readdir(extractDir, { withFileTypes: true })).filter((e) => e.isDirectory());
    if (topEntries.length === 0) throw new Error('Extracted archive was empty.');
    const freshSrcDir = path.join(extractDir, topEntries[0].name);

    const targetDir = path.join(SERVICE_DIR, svc.dirName);
    const backupDir = path.join(WORK_DIR, `backup-${svc.dirName}`);
    await fs.mkdir(WORK_DIR, { recursive: true });
    await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});

    const hadTarget = await exists(targetDir);
    if (hadTarget) {
      await copyPreservedEntries(targetDir, freshSrcDir);
      await fs.rename(targetDir, backupDir);
    }
    try {
      await fs.rename(freshSrcDir, targetDir);
      if (hadTarget) await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    } catch (swapErr) {
      if (hadTarget && (await exists(backupDir))) {
        await fs.rename(backupDir, targetDir).catch(() => {});
      }
      throw swapErr;
    }

    // 2. Refresh Python dependencies if applicable
    let binaryNote = null;
    if (svc.kind === 'python-web') {
      const venvPy = path.join(WORK_DIR, svc.venvName, 'bin', 'python');
      const req = path.join(targetDir, 'requirements.txt');
      if ((await exists(venvPy)) && (await exists(req))) {
        await execFileAsync(venvPy, ['-m', 'pip', 'install', '-q', '-r', req], { timeout: 120_000 }).catch(() => {});
      }
    } else if (svc.kind === 'python-bridge') {
      const venvPy = path.join(WORK_DIR, svc.venvName, 'bin', 'python');
      if (await exists(venvPy)) {
        await execFileAsync(venvPy, ['-m', 'pip', 'install', '-q', 'curl-cffi', 'loguru', 'orjson', 'pydantic'], { timeout: 180_000 }).catch(() => {});
      }
    }

    // 3. Update prebuilt Go binary if matching release asset exists
    if (svc.kind === 'go') {
      if (goAsset?.browser_download_url) {
        const assetPath = path.join(tmpRoot, goAsset.name);
        await downloadFile(goAsset.browser_download_url, assetPath, 90_000);
        let newBinPath = assetPath;
        if (goAsset.name.endsWith('.tar.gz') || goAsset.name.endsWith('.tgz')) {
          const binExtract = path.join(tmpRoot, 'gobin');
          await fs.mkdir(binExtract, { recursive: true });
          await execFileAsync('tar', ['-xzf', assetPath, '-C', binExtract], { timeout: 60_000 });
          const found = await execFileAsync('find', [binExtract, '-type', 'f', '-name', '*gemini*']).then((r) => r.stdout.trim().split('\n').filter(Boolean));
          if (found[0]) newBinPath = found[0];
        } else if (goAsset.name.endsWith('.zip')) {
          const binExtract = path.join(tmpRoot, 'gobin');
          await fs.mkdir(binExtract, { recursive: true });
          await execFileAsync('unzip', ['-q', '-o', assetPath, '-d', binExtract], { timeout: 60_000 });
          const found = await execFileAsync('find', [binExtract, '-type', 'f', '-name', '*gemini*']).then((r) => r.stdout.trim().split('\n').filter(Boolean));
          if (found[0]) newBinPath = found[0];
        }
        const stat = await fs.stat(newBinPath);
        if (stat.size > 1024 * 1024) {
          const destBin = path.join(WORK_DIR, 'gemini-web2api-go');
          const bakBin = `${destBin}.bak`;
          if (await exists(destBin)) await fs.copyFile(destBin, bakBin).catch(() => {});
          await fs.copyFile(newBinPath, destBin);
          await fs.chmod(destBin, 0o755);
          await fs.rm(bakBin, { force: true }).catch(() => {});
          binaryNote = latestTag ? `Binary updated to ${latestTag}` : 'Binary updated';
        }
      } else {
        binaryNote = 'Source updated (no matching macOS release binary found; existing binary kept).';
      }
    }

    const st = await readState();
    st.repos[svc.id] = {
      ...st.repos[svc.id],
      installedSha: latestSha || st.repos[svc.id].installedSha,
      installedTag: latestTag || st.repos[svc.id].installedTag,
      latestSha: latestSha || st.repos[svc.id].latestSha,
      latestTag: latestTag || st.repos[svc.id].latestTag,
      updateAvailable: false,
      checkedAt: new Date().toISOString(),
      lastUpdatedAt: new Date().toISOString(),
      lastError: null,
      binaryNote
    };
    await writeState(st);

    if (wasRunning && svc.httpCapable) {
      await startDefaultService(svc.id).catch(() => {});
    }
    return getDefaultProviderStatus();
  } catch (err) {
    const st = await readState();
    st.repos[svc.id] = {
      ...st.repos[svc.id],
      lastError: err?.message || 'Update failed.'
    };
    await writeState(st);
    throw err;
  } finally {
    updateInFlight.delete(svc.id);
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

export async function checkDefaultProviderUpdates({ force = false } = {}) {
  if (checkInFlight) return getDefaultProviderStatus();
  const st = await readState();
  if (!force && !st.autoCheck) return getDefaultProviderStatus();
  if (!force && st.lastCheckedAt && Date.now() - Date.parse(st.lastCheckedAt) < CHECK_COOLDOWN_MS) {
    return getDefaultProviderStatus();
  }

  checkInFlight = true;
  const toAutoUpdate = [];
  try {
    const now = new Date().toISOString();
    await Promise.all(
      DEFAULT_SERVICES.map(async (svc) => {
        const cur = st.repos[svc.id] || {};
        try {
          const commitInfo = await fetchJsonWithTimeout(`https://api.github.com/repos/${svc.repo}/commits/HEAD`);
          const latestSha = String(commitInfo?.sha || '').slice(0, 40);
          let latestTag = cur.latestTag || null;
          if (svc.kind === 'go') {
            try {
              const rel = await fetchJsonWithTimeout(`https://api.github.com/repos/${svc.repo}/releases/latest`);
              latestTag = rel?.tag_name || latestTag;
            } catch { /* ignore */ }
          }
          const isNewer = Boolean(
            latestSha &&
            ((cur.installedSha && cur.installedSha !== latestSha) ||
              (svc.kind === 'go' && latestTag && cur.installedTag && cur.installedTag !== latestTag))
          );
          st.repos[svc.id] = {
            ...cur,
            latestSha: latestSha || cur.latestSha,
            latestTag,
            updateAvailable: isNewer || !cur.installedSha,
            checkedAt: now,
            lastError: null
          };
          // Auto-update only when an already-tracked version has a newer upstream commit/tag
          if (st.autoUpdate && isNewer && cur.installedSha) {
            toAutoUpdate.push(svc.id);
          }
        } catch (err) {
          st.repos[svc.id] = {
            ...cur,
            checkedAt: now,
            lastError: err?.message || 'Check failed.'
          };
        }
      })
    );
    st.lastCheckedAt = now;
    await writeState(st);
  } finally {
    checkInFlight = false;
  }

  for (const id of toAutoUpdate) {
    await updateDefaultService(id).catch(() => {});
  }
  return getDefaultProviderStatus();
}

export function startBackgroundUpdateWatcher() {
  setTimeout(() => {
    checkDefaultProviderUpdates({ force: false }).catch(() => {});
  }, 15_000).unref?.();
}
