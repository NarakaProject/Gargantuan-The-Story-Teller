import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CharactersService } from '../characters/service.js';
import { BackupService } from '../exports/backup-service.js';
import { ExportService } from '../exports/service.js';
import { getNarrativeContext } from '../narratives/context-provider.js';
import { NarrativeService } from '../narratives/service.js';
import { parseBatchCredentials, sanitizeBatchPreview } from '../providers/batch-parser.js';
import { ProviderConfigStore } from '../providers/config-store.js';
import { ProviderOrchestrator } from '../providers/orchestrator.js';
import { createLogger } from '../security/redactor.js';
import { SessionsService } from '../sessions/service.js';
import { readJson, writeJsonAtomic } from '../storage/atomic.js';
import { CharactersStore } from '../storage/characters-store.js';
import { NarrativeStore } from '../storage/narratives-store.js';
import { createPackLockCoordinator } from '../storage/pack-lock.js';
import { ensureDataLayout, PathSecurityError, resolveInside } from '../storage/paths.js';
import { SessionsStore } from '../storage/sessions-store.js';
import { VaultService } from '../vault/service.js';
import { loadConfig } from './config.js';
import {
  applySecurityHeaders,
  assignRequestId,
  buildAllowedLoopbackSets,
  checkOrigin,
  isAllowedHost,
  readJsonBody,
  readRawUtf8Body,
  sendError,
  sendJson
} from './middleware.js';
import { createRouter, safeDecodePathname, serveStatic } from './router.js';

const SUPPORTED_LANGUAGES = new Set(['en', 'id']);
const SUPPORTED_THEMES = new Set(['system', 'light', 'dark']);

const DEFAULT_SETTINGS = {
  schemaVersion: '1.0.0',
  uiLanguage: 'en',
  theme: 'system',
  updatedAt: null
};

const PLANNED_API_MILESTONES = [];

function sanitizeSettings(input, current) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    const err = new Error('Settings payload must be a JSON object.');
    err.statusCode = 400;
    err.code = 'INVALID_SETTINGS';
    throw err;
  }

  const next = {
    schemaVersion: '1.0.0',
    uiLanguage: current.uiLanguage,
    theme: current.theme,
    updatedAt: new Date().toISOString()
  };

  if (Object.prototype.hasOwnProperty.call(input, 'uiLanguage')) {
    if (!SUPPORTED_LANGUAGES.has(input.uiLanguage)) {
      const err = new Error('Unsupported interface language. Use "en" or "id".');
      err.statusCode = 400;
      err.code = 'INVALID_LANGUAGE';
      throw err;
    }
    next.uiLanguage = input.uiLanguage;
  }

  if (Object.prototype.hasOwnProperty.call(input, 'theme')) {
    if (!SUPPORTED_THEMES.has(input.theme)) {
      const err = new Error('Unsupported theme. Use "system", "light", or "dark".');
      err.statusCode = 400;
      err.code = 'INVALID_THEME';
      throw err;
    }
    next.theme = input.theme;
  }

  return next;
}

/**
 * Create the local HTTP server instance without starting listen().
 * @param {Partial<{ host: string, port: number, dataDir: string, maxBodyBytes: number, env: string }>} [configOverrides]
 * @param {{ logger?: ReturnType<typeof createLogger> }} [deps]
 */
export async function createAppServer(configOverrides = {}, deps = {}) {
  const config = loadConfig(configOverrides);
  const logger = deps.logger || createLogger({ scope: 'server' });
  const layout = await ensureDataLayout(config.dataDir);
  const settingsPath = resolveInside(layout.config, 'settings.json');
  const startedAt = Date.now();

  // Initialize non-secret settings file on first run without overwriting existing data.
  let settings = await readJson(settingsPath, null);
  if (!settings) {
    settings = { ...DEFAULT_SETTINGS, updatedAt: new Date().toISOString() };
    await writeJsonAtomic(settingsPath, settings, { mode: 0o600 });
  }

  // Shared per-pack lock coordinator used by BOTH NarrativeStore and CharactersStore
  const lockCoordinator = createPackLockCoordinator();
  const charactersStore = new CharactersStore(layout, { lockCoordinator, logger });
  const narrativeStore = new NarrativeStore(layout, {
    retirementGraceMs: config.retirementGraceMs,
    lockCoordinator,
    onPackDeleted: (packId) => charactersStore.cleanupForDeletedPack(packId),
    logger
  });
  const reconciliationReport = await narrativeStore.reconcileSidecars();
  const charReconcileReport = await charactersStore.reconcileOrphans();
  if (
    reconciliationReport.stagingRemoved > 0 ||
    reconciliationReport.orphansRemoved > 0 ||
    reconciliationReport.symlinksRemoved > 0 ||
    reconciliationReport.corruptPacksPreserved.length > 0 ||
    reconciliationReport.missingSidecars.length > 0 ||
    charReconcileReport.orphansRemoved > 0 ||
    charReconcileReport.symlinksRemoved > 0
  ) {
    logger.warn('Startup reconciliation report', { ...reconciliationReport, characters: charReconcileReport });
  }
  const narrativeService = new NarrativeService(narrativeStore, {
    maxPackTotalBytes: config.maxPackTotalBytes
  });
  await narrativeService.ensureFirstRunSeed();
  // M4 — Vault & Provider Engine (F2: providers.json is sole activeCredentialId source of truth)
  const shutdownAbortController = new AbortController();
  const providerConfigStore = new ProviderConfigStore(layout);
  await providerConfigStore.load();
  const vaultService = new VaultService(layout, {
    logger,
    autoLockMinutes: deps.autoLockMinutes,
    kdfOverride: deps.kdfOverride,
    now: deps.vaultNow,
    onCredentialDeleted: (credentialId) => providerConfigStore.clearCredentialReference(credentialId)
  });
  await vaultService.init();
  const providerOrchestrator = new ProviderOrchestrator(vaultService, providerConfigStore, {
    logger,
    adapters: deps.providerAdapters,
    shutdownSignal: shutdownAbortController.signal,
    attemptTimeoutMs: deps.attemptTimeoutMs,
    totalDeadlineMs: deps.totalDeadlineMs
  });

  const charactersService = new CharactersService(narrativeService, charactersStore, {
    generationPort: deps.generationPort || providerOrchestrator
  });

  // M5 — Story Session Engine (frozen baselines, JSONL turns & summaries)
  const sessionsStore = new SessionsStore(layout, { logger });
  const sessionsService = new SessionsService(narrativeService, charactersService, sessionsStore, {
    providerOrchestrator,
    logger
  });

  // M7 — Secret-free portable export/re-import & local backups
  const exportService = new ExportService(layout, {
    narrativeStore,
    charactersStore,
    sessionsStore,
    providerConfigStore,
    settingsPath
  });
  const backupService = new BackupService(layout, exportService);

  const router = createRouter();

  router.get('/api/health', async (_req, res, { requestId }) => {
    sendJson(res, 200, {
      status: 'ok',
      appName: config.appName,
      version: config.version,
      milestone: config.milestone,
      nodeVersion: process.version,
      host: config.host,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      requestId
    });
  });

  router.get('/api/system/info', async (_req, res, { requestId }) => {
    sendJson(res, 200, {
      appName: config.appName,
      version: config.version,
      milestone: config.milestone,
      runtime: {
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch
      },
      network: {
        host: config.host,
        loopbackOnly: true
      },
      storage: {
        layoutReady: true,
        dataDirLabel: path.basename(layout.root)
      },
      capabilities: {
        implemented: [
          'foundation',
          'loopback-security',
          'redaction',
          'atomic-storage',
          'jsonl-recovery',
          'ui-shell',
          'i18n-en-id',
          'narrative-packs',
          'markdown-import',
          'narrative-context-readonly',
          'character-discovery',
          'identity-resolution',
          'manual-character-integration',
          'session-init-draft',
          'credential-vault',
          'provider-engine-groq-gemini'
        ],
        planned: PLANNED_API_MILESTONES.map((item) => ({
          milestone: item.milestone,
          label: item.label,
          status: 'planned'
        }))
      },
      requestId
    });
  });

  router.get('/api/settings', async (_req, res, { requestId }) => {
    const current = await readJson(settingsPath, settings);
    sendJson(res, 200, {
      settings: {
        schemaVersion: current.schemaVersion || '1.0.0',
        uiLanguage: SUPPORTED_LANGUAGES.has(current.uiLanguage) ? current.uiLanguage : 'en',
        theme: SUPPORTED_THEMES.has(current.theme) ? current.theme : 'system',
        updatedAt: current.updatedAt || null
      },
      requestId
    });
  });

  router.patch('/api/settings', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const current = await readJson(settingsPath, settings);
    const next = sanitizeSettings(body, current);
    await writeJsonAtomic(settingsPath, next, { mode: 0o600 });
    settings = next;
    sendJson(res, 200, { settings: next, requestId });
  });

  // M2 — Narrative Plug-and-Play System routes
  router.get('/api/narratives', async (_req, res, { requestId }) => {
    const data = await narrativeService.list();
    sendJson(res, 200, { ...data, requestId });
  });

  router.get('/api/narratives/active/context', async (_req, res, { requestId, query }) => {
    const parseList = (name) => {
      const raw = query.get(name);
      return raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    };
    const context = await getNarrativeContext(narrativeService, {
      characterIds: parseList('characters'),
      locationIds: parseList('locations'),
      entityIds: parseList('entities')
    });
    if (!context) {
      sendError(res, 404, 'NO_ACTIVE_PACK', 'No active narrative pack is selected.', requestId);
      return;
    }
    sendJson(res, 200, { context, requestId });
  });

  router.post('/api/narratives/import/preview', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const preview = await narrativeService.previewImport(body);
    sendJson(res, 200, { preview, requestId });
  });

  router.post('/api/narratives/import/confirm', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const saved = await narrativeService.confirmImport(body);
    sendJson(res, 201, { ...saved, requestId });
  });

  router.get(/^\/api\/narratives\/(?<packId>[^/]+)$/, async (_req, res, { requestId, params }) => {
    const result = await narrativeService.get(params.packId);
    sendJson(res, 200, { ...result, requestId });
  });

  router.post(/^\/api\/narratives\/(?<packId>[^/]+)\/select$/, async (_req, res, { requestId, params }) => {
    const result = await narrativeService.selectActive(params.packId);
    sendJson(res, 200, { ...result, requestId });
  });

  router.delete(/^\/api\/narratives\/(?<packId>[^/]+)$/, async (_req, res, { requestId, params, query }) => {
    const confirmed = query.get('confirm') === 'true';
    const result = await narrativeService.deletePack(params.packId, { confirmed });
    sendJson(res, 200, { ...result, requestId });
  });

  // M2 v3.1 — Flexible raw multi-document import & management routes
  router.post(/^\/api\/narratives\/(?<packId>[^/]+)\/documents\/import\/preview$/, async (req, res, { requestId, params, query }) => {
    const { buffer, text, format } = await readRawUtf8Body(req, config.maxDocumentBytes);
    const preview = await narrativeService.previewDocumentImport({
      packId: params.packId,
      rawBuffer: buffer,
      text,
      format,
      filename: query.get('filename') || null,
      title: query.get('title') || null,
      role: query.get('role') || 'notes',
      order: query.get('order'),
      docId: query.get('docId') || null
    });
    sendJson(res, 200, { preview, requestId });
  });

  router.post(/^\/api\/narratives\/(?<packId>[^/]+)\/documents\/import\/confirm$/, async (req, res, { requestId, params, query }) => {
    if (query.get('confirmed') !== 'true') {
      sendError(res, 400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation (confirmed=true) is required.', requestId);
      return;
    }
    const expectedSha256 = req.headers['x-expected-sha256'];
    const { buffer, text, format } = await readRawUtf8Body(req, config.maxDocumentBytes);

    let promotedBlockIds = [];
    let relationships = null;
    const rawMetaHeader = req.headers['x-gargantuan-doc-meta'];
    if (typeof rawMetaHeader === 'string' && rawMetaHeader.trim().length > 0) {
      if (Buffer.byteLength(rawMetaHeader, 'utf8') > 16384) {
        sendError(res, 413, 'META_HEADER_TOO_LARGE', 'X-Gargantuan-Doc-Meta exceeds 16 KiB limit.', requestId);
        return;
      }
      try {
        const parsedMeta = JSON.parse(Buffer.from(rawMetaHeader.trim(), 'base64url').toString('utf8'));
        if (Array.isArray(parsedMeta.promotedBlockIds)) promotedBlockIds = parsedMeta.promotedBlockIds;
        if (Array.isArray(parsedMeta.relationships)) relationships = parsedMeta.relationships;
      } catch {
        sendError(res, 400, 'INVALID_META_HEADER', 'Malformed X-Gargantuan-Doc-Meta header.', requestId);
        return;
      }
    }

    const result = await narrativeService.confirmDocumentImport({
      packId: params.packId,
      rawBuffer: buffer,
      text,
      format,
      expectedSha256,
      filename: query.get('filename') || null,
      title: query.get('title') || null,
      role: query.get('role') || 'notes',
      order: query.get('order'),
      docId: query.get('docId') || null,
      replaceExisting: query.get('replaceExisting') === 'true',
      promotedBlockIds,
      relationships
    });
    sendJson(res, 201, { ...result, requestId });
  });

  router.get(/^\/api\/narratives\/(?<packId>[^/]+)\/documents\/(?<docId>[^/]+)\/raw$/, async (_req, res, { params }) => {
    const file = await narrativeService.getDocumentRaw(params.packId, params.docId);
    const safeDownloadName = file.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    res.writeHead(200, {
      'Content-Type': file.contentType,
      'Content-Disposition': `attachment; filename="${safeDownloadName}"`,
      'X-Content-SHA256': file.sha256,
      'Cache-Control': 'no-store',
      'Content-Length': file.rawBuffer.byteLength
    });
    res.end(file.rawBuffer);
  });

  router.get(/^\/api\/narratives\/(?<packId>[^/]+)\/documents\/(?<docId>[^/]+)$/, async (_req, res, { requestId, params, query }) => {
    const offset = query.get('offset') !== null ? Number.parseInt(query.get('offset'), 10) : 0;
    const limit = query.get('limit') !== null ? Number.parseInt(query.get('limit'), 10) : 200;
    const includeRaw = query.get('includeRaw') === 'true';
    const result = await narrativeService.getDocument(params.packId, params.docId, { offset, limit, includeRaw });
    sendJson(res, 200, { ...result, requestId });
  });

  router.patch(/^\/api\/narratives\/(?<packId>[^/]+)\/documents\/(?<docId>[^/]+)$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const result = await narrativeService.updateDocument(params.packId, params.docId, body);
    sendJson(res, 200, { ...result, requestId });
  });

  router.delete(/^\/api\/narratives\/(?<packId>[^/]+)\/documents\/(?<docId>[^/]+)$/, async (_req, res, { requestId, params, query }) => {
    const confirmed = query.get('confirm') === 'true';
    const result = await narrativeService.deleteDocument(params.packId, params.docId, { confirmed });
    sendJson(res, 200, { ...result, requestId });
  });

  // M3 — Character Integration Engine routes (deterministic + manual + provider-neutral port)
  router.get(/^\/api\/characters\/(?<packId>[^/]+)\/discover$/, async (_req, res, { requestId, params }) => {
    const result = await charactersService.discover(params.packId);
    sendJson(res, 200, { ...result, requestId });
  });

  router.post(/^\/api\/characters\/(?<packId>[^/]+)\/resolve$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const result = await charactersService.resolveIdentity(params.packId, body);
    sendJson(res, 200, { ...result, requestId });
  });

  router.get(/^\/api\/characters\/(?<packId>[^/]+)\/integrations$/, async (_req, res, { requestId, params }) => {
    const result = await charactersService.listIntegrations(params.packId);
    sendJson(res, 200, { ...result, requestId });
  });

  router.post(/^\/api\/characters\/(?<packId>[^/]+)\/integrations\/prepare$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const result = await charactersService.prepareIntegration(params.packId, body);
    sendJson(res, 200, { ...result, requestId });
  });

  router.post(/^\/api\/characters\/(?<packId>[^/]+)\/integrations\/manual$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const result = await charactersService.createManualIntegration(params.packId, body);
    sendJson(res, 201, { ...result, requestId });
  });

  router.post(/^\/api\/characters\/(?<packId>[^/]+)\/integrations\/generate$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const reqAbort = new AbortController();
    const onResClose = () => { if (!res.writableEnded) reqAbort.abort(new Error('client_disconnected')); };
    const onReqAbort = () => reqAbort.abort(new Error('client_aborted'));
    res.once('close', onResClose);
    req.once('aborted', onReqAbort);
    try {
      const result = await charactersService.generateIntegration(params.packId, body, reqAbort.signal);
      sendJson(res, 201, { ...result, requestId });
    } finally {
      res.removeListener('close', onResClose);
      req.removeListener('aborted', onReqAbort);
    }
  });

  router.post(/^\/api\/characters\/(?<packId>[^/]+)\/integrations\/(?<integrationId>[^/]+)\/revise$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const reqAbort = new AbortController();
    const onResClose = () => { if (!res.writableEnded) reqAbort.abort(new Error('client_disconnected')); };
    const onReqAbort = () => reqAbort.abort(new Error('client_aborted'));
    res.once('close', onResClose);
    req.once('aborted', onReqAbort);
    try {
      const result = await charactersService.reviseIntegration(params.packId, params.integrationId, body, reqAbort.signal);
      sendJson(res, 201, { ...result, requestId });
    } finally {
      res.removeListener('close', onResClose);
      req.removeListener('aborted', onReqAbort);
    }
  });

  router.post(/^\/api\/characters\/(?<packId>[^/]+)\/integrations\/(?<integrationId>[^/]+)\/decision$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const result = await charactersService.decideIntegration(params.packId, params.integrationId, body);
    sendJson(res, 200, { ...result, requestId });
  });

  router.post(/^\/api\/characters\/(?<packId>[^/]+)\/session-draft$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const result = await charactersService.createSessionDraft(params.packId, body);
    sendJson(res, 201, { ...result, requestId });
  });

  router.get(/^\/api\/characters\/(?<packId>[^/]+)$/, async (_req, res, { requestId, params }) => {
    const result = await charactersService.list(params.packId);
    sendJson(res, 200, { ...result, requestId });
  });

  router.post(/^\/api\/characters\/(?<packId>[^/]+)$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const result = await charactersService.createCharacter(params.packId, body);
    sendJson(res, 201, { ...result, requestId });
  });

  // M5 — Story Sessions CRUD routes
  router.get('/api/sessions', async (_req, res, { requestId }) => {
    const data = await sessionsService.list();
    sendJson(res, 200, { ...data, requestId });
  });

  router.post('/api/sessions', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const created = await sessionsService.create(body);
    sendJson(res, 201, { ...created, requestId });
  });

  router.get(/^\/api\/sessions\/(?<sessionId>[^/]+)$/, async (_req, res, { requestId, params, query }) => {
    const offset = query.get('offset') !== null ? Number.parseInt(query.get('offset'), 10) : 0;
    const limit = query.get('limit') !== null ? Number.parseInt(query.get('limit'), 10) : 100;
    const result = await sessionsService.get(params.sessionId, { offset, limit });
    sendJson(res, 200, { ...result, requestId });
  });

  router.patch(/^\/api\/sessions\/(?<sessionId>[^/]+)$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const result = await sessionsService.update(params.sessionId, body);
    sendJson(res, 200, { ...result, requestId });
  });

  router.post(/^\/api\/sessions\/(?<sessionId>[^/]+)\/opening\/stream$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const reqAbort = new AbortController();
    const onClose = () => { if (!res.writableEnded) reqAbort.abort(new Error('client_disconnected')); };
    res.once('close', onClose);
    let sseOpen = false;
    const ensureSse = () => {
      if (sseOpen || res.writableEnded || res.destroyed) return;
      sseOpen = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Request-Id': requestId
      });
      res.flushHeaders?.();
    };
    const writeEvent = (event, data) => {
      if (res.writableEnded || res.destroyed) return;
      ensureSse();
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      await sessionsService.generateOpeningStream(params.sessionId, body, {
        signal: reqAbort.signal,
        onEvent: (evt) => {
          const { type, ...rest } = evt;
          writeEvent(type, rest);
        }
      });
      if (sseOpen && !res.writableEnded) res.end();
    } catch (error) {
      if (!sseOpen) throw error;
      if (error?.code === 'REQUEST_CANCELLED' || reqAbort.signal.aborted) {
        writeEvent('generation_cancelled', { code: 'REQUEST_CANCELLED', message: error?.message || 'Generation cancelled.' });
      } else {
        writeEvent('generation_failed', {
          code: error?.code || 'GENERATION_FAILED',
          message: error?.message || 'Generation failed.',
          statusCode: error?.statusCode || 500
        });
      }
      if (!res.writableEnded) res.end();
    } finally {
      res.removeListener('close', onClose);
    }
  });

  router.post(/^\/api\/sessions\/(?<sessionId>[^/]+)\/opening$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const reqAbort = new AbortController();
    const onResClose = () => { if (!res.writableEnded) reqAbort.abort(new Error('client_disconnected')); };
    res.once('close', onResClose);
    try {
      const result = await sessionsService.generateOpening(params.sessionId, body, reqAbort.signal);
      sendJson(res, 201, { ...result, requestId });
    } finally {
      res.removeListener('close', onResClose);
    }
  });

  router.post(/^\/api\/sessions\/(?<sessionId>[^/]+)\/turns\/regenerate$/, async (req, res, { requestId, params }) => {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    const body = contentType.includes('application/json') ? await readJsonBody(req, 16 * 1024) : {};
    const reqAbort = new AbortController();
    const onResClose = () => { if (!res.writableEnded) reqAbort.abort(new Error('client_disconnected')); };
    res.once('close', onResClose);
    try {
      const result = await sessionsService.regenerateLastTurn(params.sessionId, {
        idempotencyKey: body.idempotencyKey,
        expectedLastSeq: body.expectedLastSeq,
        signal: reqAbort.signal
      });
      sendJson(res, result.deduplicated ? 200 : 201, { ...result, requestId });
    } finally {
      res.removeListener('close', onResClose);
    }
  });

  router.post(/^\/api\/sessions\/(?<sessionId>[^/]+)\/turns\/stream$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const reqAbort = new AbortController();
    const onClose = () => { if (!res.writableEnded) reqAbort.abort(new Error('client_disconnected')); };
    res.once('close', onClose);
    let sseOpen = false;
    const ensureSse = () => {
      if (sseOpen || res.writableEnded || res.destroyed) return;
      sseOpen = true;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'X-Request-Id': requestId
      });
      res.flushHeaders?.();
    };
    const writeEvent = (event, data) => {
      if (res.writableEnded || res.destroyed) return;
      ensureSse();
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      await sessionsService.submitTurnStream(params.sessionId, body, {
        signal: reqAbort.signal,
        onEvent: (evt) => {
          const { type, ...rest } = evt;
          writeEvent(type, rest);
        }
      });
      if (sseOpen && !res.writableEnded) res.end();
    } catch (error) {
      if (!sseOpen) throw error;
      if (error?.code === 'REQUEST_CANCELLED' || reqAbort.signal.aborted) {
        writeEvent('generation_cancelled', { code: 'REQUEST_CANCELLED', message: error?.message || 'Generation cancelled.' });
      } else {
        writeEvent('generation_failed', {
          code: error?.code || 'GENERATION_FAILED',
          message: error?.message || 'Generation failed.',
          statusCode: error?.statusCode || 500
        });
      }
      if (!res.writableEnded) res.end();
    } finally {
      res.removeListener('close', onClose);
    }
  });

  router.post(/^\/api\/sessions\/(?<sessionId>[^/]+)\/turns$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const reqAbort = new AbortController();
    const onResClose = () => { if (!res.writableEnded) reqAbort.abort(new Error('client_disconnected')); };
    res.once('close', onResClose);
    try {
      const result = await sessionsService.submitTurn(params.sessionId, body, reqAbort.signal);
      sendJson(res, result.deduplicated ? 200 : 201, { ...result, requestId });
    } finally {
      res.removeListener('close', onResClose);
    }
  });

  router.post(/^\/api\/sessions\/(?<sessionId>[^/]+)\/summarize$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const reqAbort = new AbortController();
    const onResClose = () => { if (!res.writableEnded) reqAbort.abort(new Error('client_disconnected')); };
    res.once('close', onResClose);
    try {
      const result = await sessionsService.summarize(params.sessionId, {
        keepRecentTurns: body.keepRecentTurns,
        signal: reqAbort.signal
      });
      sendJson(res, result.skipped ? 200 : 201, { ...result, requestId });
    } finally {
      res.removeListener('close', onResClose);
    }
  });

  router.post(/^\/api\/sessions\/(?<sessionId>[^/]+)\/preview$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, config.maxBodyBytes);
    const reqAbort = new AbortController();
    const onResClose = () => { if (!res.writableEnded) reqAbort.abort(new Error('client_disconnected')); };
    res.once('close', onResClose);
    try {
      const result = await sessionsService.previewTurn(params.sessionId, body, reqAbort.signal);
      sendJson(res, 200, { preview: result, requestId });
    } finally {
      res.removeListener('close', onResClose);
    }
  });

  // M7.0 — Portable Secret-Free Export & Re-Import routes
  const MAX_IMPORT_JSON_BYTES = 48 * 1024 * 1024;
  router.post('/api/exports/create', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, 16 * 1024);
    const bundle = await exportService.createExport({
      scope: body.scope || 'project',
      targetId: body.targetId || null,
      includePreferences: body.includePreferences === true
    });
    sendJson(res, 200, { bundle, requestId });
  });

  router.post('/api/exports/preview', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, MAX_IMPORT_JSON_BYTES);
    const bundle = body.bundle || body;
    const preview = await exportService.previewImport(bundle);
    sendJson(res, 200, { preview, requestId });
  });

  router.post('/api/exports/import', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, MAX_IMPORT_JSON_BYTES);
    const bundle = body.bundle;
    const result = await exportService.applyImport(bundle, {
      confirm: body.confirm === true,
      replaceExisting: body.replaceExisting === true
    });
    sendJson(res, 200, { result, requestId });
  });

  // M7.1 — Local Secret-Free Backup & Restore routes
  router.get('/api/backups', async (_req, res, { requestId }) => {
    const data = await backupService.listBackups();
    sendJson(res, 200, { ...data, requestId });
  });

  router.post('/api/backups', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, 16 * 1024);
    const backup = await backupService.createBackup({ label: body.label || '' });
    sendJson(res, 201, { backup, requestId });
  });

  router.get(/^\/api\/backups\/(?<backupId>[^/]+)\/preview$/, async (_req, res, { requestId, params }) => {
    const preview = await backupService.previewRestore(params.backupId);
    sendJson(res, 200, { preview, requestId });
  });

  router.post(/^\/api\/backups\/(?<backupId>[^/]+)\/restore$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, 16 * 1024);
    const result = await backupService.restoreBackup(params.backupId, {
      confirm: body.confirm === true,
      replaceExisting: body.replaceExisting === true
    });
    sendJson(res, 200, { result, requestId });
  });

  router.delete(/^\/api\/backups\/(?<backupId>[^/]+)$/, async (_req, res, { requestId, params, query }) => {
    const result = await backupService.deleteBackup(params.backupId, { confirmed: query.get('confirm') === 'true' });
    sendJson(res, 200, { ...result, requestId });
  });

  router.delete(/^\/api\/sessions\/(?<sessionId>[^/]+)$/, async (_req, res, { requestId, params, query }) => {
    const confirmed = query.get('confirm') === 'true';
    const result = await sessionsService.delete(params.sessionId, { confirmed });
    sendJson(res, 200, { ...result, requestId });
  });

  // M4 — Credential Vault routes (never return plaintext keys or ciphertext)
  router.get('/api/vault/status', async (_req, res, { requestId }) => {
    const status = await vaultService.getStatus();
    sendJson(res, 200, { vault: status, requestId });
  });

  router.post('/api/vault/create', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, 8 * 1024);
    const status = await vaultService.create(body.masterSecret, { autoLockMinutes: body.autoLockMinutes });
    sendJson(res, 201, { vault: status, requestId });
  });

  router.post('/api/vault/unlock', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, 8 * 1024);
    const status = await vaultService.unlock(body.masterSecret);
    sendJson(res, 200, { vault: status, requestId });
  });

  router.post('/api/vault/lock', async (_req, res, { requestId }) => {
    const result = await vaultService.lock();
    providerOrchestrator.invalidateDiscoveryCache();
    sendJson(res, 200, { vault: result, requestId });
  });

  router.patch('/api/vault/settings', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, 4 * 1024);
    const result = vaultService.setAutoLockMinutes(body.autoLockMinutes);
    sendJson(res, 200, { ...result, requestId });
  });

  router.post('/api/vault/credentials', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, 16 * 1024);
    const credential = await vaultService.addCredential({
      providerId: body.providerId,
      label: body.label,
      apiKey: body.apiKey
    });
    providerOrchestrator.invalidateDiscoveryCache(body.providerId);
    sendJson(res, 201, { credential, requestId });
  });

  // M4.1 — Batch API-key import (preview never exposes plaintext; import persists atomically)
  router.post('/api/vault/credentials/batch/preview', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, 64 * 1024);
    const existingFps = vaultService.state === 'unlocked' ? vaultService.getExistingKeyFingerprints() : new Set();
    const parsed = parseBatchCredentials(body.text, existingFps);
    sendJson(res, 200, { preview: sanitizeBatchPreview(parsed), vaultUnlocked: vaultService.state === 'unlocked', requestId });
  });

  router.post('/api/vault/credentials/batch/import', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, 64 * 1024);
    vaultService.requireUnlocked();
    const existingFps = vaultService.getExistingKeyFingerprints();
    const parsed = parseBatchCredentials(body.text, existingFps);
    const result = await vaultService.batchAddCredentials(parsed.acceptedEntries);
    providerOrchestrator.invalidateDiscoveryCache();
    sendJson(res, 201, {
      imported: result.imported,
      skippedDuplicates: result.skippedDuplicates,
      preview: sanitizeBatchPreview(parsed),
      requestId
    });
  });

  router.put(/^\/api\/vault\/credentials\/(?<credId>[^/]+)$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, 16 * 1024);
    const credential = await vaultService.updateCredential(params.credId, {
      label: body.label,
      apiKey: body.apiKey
    });
    sendJson(res, 200, { credential, requestId });
  });

  router.delete(/^\/api\/vault\/credentials\/(?<credId>[^/]+)$/, async (_req, res, { requestId, params, query }) => {
    if (query.get('confirm') !== 'true') {
      sendError(res, 400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation (confirm=true) is required.', requestId);
      return;
    }
    const result = await vaultService.deleteCredential(params.credId);
    providerOrchestrator.invalidateDiscoveryCache();
    sendJson(res, 200, { ...result, requestId });
  });

  router.post('/api/vault/change-master-secret', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, 8 * 1024);
    const result = await vaultService.changeMasterSecret(body.currentSecret, body.newSecret);
    sendJson(res, 200, { ...result, requestId });
  });

  router.post('/api/vault/rotate-dek', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, 8 * 1024);
    if (body.confirm !== true) {
      sendError(res, 400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation (confirm: true) is required.', requestId);
      return;
    }
    const result = await vaultService.rotateDek(body.masterSecret);
    sendJson(res, 200, { ...result, requestId });
  });

  router.post('/api/vault/restore', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, 8 * 1024);
    const status = await vaultService.restoreFromBackup(body.masterSecret);
    sendJson(res, 200, { vault: status, requestId });
  });

  // M4 — Provider Configuration, Models & Connectivity routes
  router.get('/api/providers', async (_req, res, { requestId }) => {
    const overview = providerOrchestrator.getPublicOverview();
    sendJson(res, 200, { ...overview, requestId });
  });

  router.put('/api/providers/active', async (req, res, { requestId }) => {
    const body = await readJsonBody(req, 4 * 1024);
    await providerConfigStore.setActiveProvider(body.providerId);
    sendJson(res, 200, { ...providerOrchestrator.getPublicOverview(), requestId });
  });

  router.put(/^\/api\/providers\/(?<providerId>[^/]+)\/config$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, 16 * 1024);
    await providerConfigStore.updateProviderConfig(params.providerId, body);
    providerOrchestrator.invalidateDiscoveryCache(params.providerId);
    sendJson(res, 200, { ...providerOrchestrator.getPublicOverview(), requestId });
  });

  router.put(/^\/api\/providers\/(?<providerId>[^/]+)\/active-credential$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, 4 * 1024);
    const credId = body.credentialId === null ? null : body.credentialId;
    if (credId !== null) {
      vaultService.requireUnlocked();
      const meta = vaultService.getCredentialMeta(credId);
      if (!meta) {
        sendError(res, 404, 'CREDENTIAL_NOT_FOUND', 'Credential not found in unlocked vault.', requestId);
        return;
      }
      if (meta.providerId !== params.providerId) {
        sendError(res, 409, 'CREDENTIAL_PROVIDER_MISMATCH', 'Credential belongs to a different provider.', requestId);
        return;
      }
    }
    await providerConfigStore.setActiveCredential(params.providerId, credId);
    providerOrchestrator.invalidateDiscoveryCache(params.providerId);
    sendJson(res, 200, { ...providerOrchestrator.getPublicOverview(), requestId });
  });

  router.put(/^\/api\/providers\/(?<providerId>[^/]+)\/selection-mode$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, 4 * 1024);
    await providerConfigStore.updateProviderConfig(params.providerId, { selectionMode: body.selectionMode });
    sendJson(res, 200, { ...providerOrchestrator.getPublicOverview(), requestId });
  });

  router.put(/^\/api\/providers\/(?<providerId>[^/]+)\/credential-state\/(?<credId>[^/]+)$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, 4 * 1024);
    if (typeof body.enabled !== 'boolean') {
      sendError(res, 400, 'INVALID_INPUT', 'enabled must be a boolean.', requestId);
      return;
    }
    await providerConfigStore.setCredentialEnabled(params.credId, body.enabled);
    sendJson(res, 200, { ...providerOrchestrator.getPublicOverview(), requestId });
  });

  router.post(/^\/api\/providers\/(?<providerId>[^/]+)\/credentials\/(?<credId>[^/]+)\/test$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, 4 * 1024);
    const reqAbort = new AbortController();
    const onResClose = () => { if (!res.writableEnded) reqAbort.abort(new Error('client_disconnected')); };
    res.once('close', onResClose);
    try {
      const result = await providerOrchestrator.testCredential(params.providerId, params.credId, {
        modelId: body.modelId,
        signal: reqAbort.signal
      });
      sendJson(res, 200, { result, requestId });
    } finally {
      res.removeListener('close', onResClose);
    }
  });

  router.get(/^\/api\/providers\/(?<providerId>[^/]+)\/models$/, async (_req, res, { requestId, params, query }) => {
    const refresh = query.get('refresh') === 'true';
    const result = await providerOrchestrator.discoverModels(params.providerId, { refresh });
    sendJson(res, 200, { ...result, requestId });
  });

  router.post(/^\/api\/providers\/(?<providerId>[^/]+)\/test$/, async (req, res, { requestId, params }) => {
    const body = await readJsonBody(req, 4 * 1024);
    const reqAbort = new AbortController();
    const onResClose = () => { if (!res.writableEnded) reqAbort.abort(new Error('client_disconnected')); };
    res.once('close', onResClose);
    try {
      const result = await providerOrchestrator.testProvider(params.providerId, {
        modelId: body.modelId,
        signal: reqAbort.signal
      });
      sendJson(res, 200, { result, requestId });
    } finally {
      res.removeListener('close', onResClose);
    }
  });

  // Dynamically populated once server.listen() binds to a concrete port (supports port 0 in tests).
  let loopbackSets = buildAllowedLoopbackSets(config.port);

  const server = http.createServer(async (req, res) => {
    const requestId = assignRequestId(req, res);
    applySecurityHeaders(res);

    try {
      const address = server.address();
      if (address && typeof address === 'object' && address.port) {
        loopbackSets = buildAllowedLoopbackSets(address.port);
      }

      if (!isAllowedHost(req, loopbackSets.hosts)) {
        sendError(res, 403, 'INVALID_HOST', 'Rejected invalid or non-loopback Host header.', requestId);
        return;
      }

      const originCheck = checkOrigin(req, loopbackSets.origins);
      if (!originCheck.allowed) {
        sendError(res, 403, 'INVALID_ORIGIN', originCheck.reason || 'Rejected request origin.', requestId);
        return;
      }

      const rawUrl = req.url || '/';
      const rawPathname = rawUrl.split('?')[0].split('#')[0];
      // Check raw pathname before WHATWG URL normalization collapses /../ or /%2e%2e/
      const decodedRawPathname = safeDecodePathname(rawPathname);
      if (
        decodedRawPathname.split('/').includes('..') ||
        decodedRawPathname.includes('\\') ||
        decodedRawPathname.includes('\0')
      ) {
        throw new PathSecurityError('Parent directory traversal is not allowed.');
      }

      const parsedUrl = new URL(rawUrl, `http://127.0.0.1:${(address && typeof address === 'object' && address.port) || config.port || 4310}`);
      const pathname = safeDecodePathname(parsedUrl.pathname);
      const method = (req.method || 'GET').toUpperCase();

      const matched = router.match(method, pathname);
      if (matched) {
        await matched.handler(req, res, { requestId, params: matched.params, query: parsedUrl.searchParams });
        return;
      }

      if (pathname.startsWith('/api/')) {
        const planned = PLANNED_API_MILESTONES.find(
          (item) => pathname === item.prefix || pathname.startsWith(`${item.prefix}/`)
        );
        if (planned) {
          sendError(
            res,
            501,
            'NOT_IMPLEMENTED',
            `${planned.label} is planned for ${planned.milestone} and not implemented in M1.`,
            requestId,
            { milestone: planned.milestone }
          );
          return;
        }
        sendError(res, 404, 'API_NOT_FOUND', 'API endpoint not found.', requestId);
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', requestId);
        return;
      }

      const served = await serveStatic(config.uiDir, pathname, res);
      if (!served) {
        sendError(res, 404, 'NOT_FOUND', 'Resource not found.', requestId);
      }
    } catch (error) {
      if (error instanceof PathSecurityError) {
        logger.warn('Blocked unsafe path request', { requestId, code: error.code });
        sendError(res, error.statusCode, error.code, 'Rejected unsafe request path.', requestId);
        return;
      }

      const statusCode =
        error && Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 600
          ? error.statusCode
          : 500;
      const code = error && typeof error.code === 'string' ? error.code : 'INTERNAL_ERROR';

      if (statusCode >= 500) {
        logger.error('Unhandled request error', { requestId, code, error });
        sendError(res, statusCode, code, 'An internal server error occurred.', requestId);
      } else {
        const extra = {};
        if (Array.isArray(error.errors)) extra.errors = error.errors;
        if (Array.isArray(error.warnings)) extra.warnings = error.warnings;
        if (Array.isArray(error.ignoredContent)) extra.ignoredContent = error.ignoredContent;
        if (error.packId) extra.packId = error.packId;
        if (error.documentId) extra.documentId = error.documentId;
        if (error.existingPackTitle) extra.existingPackTitle = error.existingPackTitle;
        if (error.commitOutcome) extra.commitOutcome = error.commitOutcome;
        if (Array.isArray(error.requiredWarnings)) extra.requiredWarnings = error.requiredWarnings;
        if (error.fromState) extra.fromState = error.fromState;
        if (error.toState) extra.toState = error.toState;
        sendError(res, statusCode, code, error.message || 'Request failed.', requestId, extra);
      }
    }
  });

  return {
    server,
    config,
    layout,
    logger,
    narrativeStore,
    narrativeService,
    charactersStore,
    charactersService,
    sessionsStore,
    sessionsService,
    exportService,
    backupService,
    vaultService,
    providerConfigStore,
    providerOrchestrator,
    shutdownAbortController,
    reconciliationReport
  };
}

/**
 * Start the HTTP server bound strictly to loopback.
 */
export async function startServer(configOverrides = {}) {
  const { server, config, logger, narrativeStore, vaultService, shutdownAbortController } = await createAppServer(configOverrides);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : config.port;
  const displayHost = config.host === '::1' ? '[::1]' : config.host;
  logger.info('Server started', {
    url: `http://${displayHost}:${port}`,
    milestone: config.milestone,
    loopbackOnly: true
  });

  const shutdown = () => {
    logger.info('Shutting down server');
    shutdownAbortController.abort(new Error('server_shutdown'));
    narrativeStore.beginShutdown();
    server.close(async () => {
      await vaultService.lock().catch(() => {});
      await narrativeStore.waitForActiveReaders(5000);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return { server, config, port, narrativeStore };
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  startServer().catch((error) => {
    const logger = createLogger({ scope: 'server' });
    logger.error('Failed to start server', { error });
    process.exit(1);
  });
}
