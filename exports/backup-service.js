import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from '../storage/atomic.js';
import {
  assertNoSymlinkEscape,
  assertSafeSegment,
  ensureDir,
  resolveInside
} from '../storage/paths.js';

/**
 * M7.1 — Local Secret-Free Backup & Restore Service.
 *
 * Reuses `ExportService` for consistent allowlist packaging, checksum verification,
 * conflict preview, and recoverable restore.
 * Backups live strictly inside `<dataDir>/backups/` (`0700` dir / `0600` files) and
 * NEVER include `vault.enc.json`, `vault.enc.bak`, API keys, or master secrets.
 */

function makeError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export class BackupService {
  /**
   * @param {{ root: string }} layout
   * @param {import('./service.js').ExportService} exportService
   */
  constructor(layout, exportService) {
    this.backupsDir = path.join(layout.root, 'backups');
    this.exportService = exportService;
  }

  async _resolveBackupFile(backupId) {
    const safeId = assertSafeSegment(String(backupId || ''), 'backup ID');
    await ensureDir(this.backupsDir, 0o700);
    const full = resolveInside(this.backupsDir, `${safeId}.json`);
    return assertNoSymlinkEscape(this.backupsDir, full);
  }

  async createBackup({ label = '' } = {}) {
    await ensureDir(this.backupsDir, 0o700);
    const bundle = await this.exportService.createExport({
      scope: 'project',
      includePreferences: true
    });
    const backupId = `bkp_${new Date().toISOString().replace(/[:.]/g, '-')}_${crypto.randomUUID().slice(0, 6)}`;
    const record = {
      backupId,
      label: typeof label === 'string' ? label.trim().slice(0, 120) : '',
      createdAt: bundle.createdAt,
      secretFree: true,
      bundle
    };
    const filePath = await this._resolveBackupFile(backupId);
    await writeJsonAtomic(filePath, record, { mode: 0o600, strictDirSync: true });
    const stat = await fs.stat(filePath);
    return {
      backupId,
      label: record.label,
      createdAt: record.createdAt,
      secretFree: true,
      sizeBytes: stat.size,
      packageSha256: bundle.packageSha256,
      manifest: bundle.manifest
    };
  }

  async listBackups() {
    await ensureDir(this.backupsDir, 0o700);
    const entries = await fs.readdir(this.backupsDir, { withFileTypes: true }).catch(() => []);
    const backups = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const backupId = entry.name.slice(0, -5);
      try {
        const filePath = await this._resolveBackupFile(backupId);
        const stat = await fs.stat(filePath);
        const raw = JSON.parse(await fs.readFile(filePath, 'utf8'));
        backups.push({
          backupId: raw.backupId || backupId,
          label: raw.label || '',
          createdAt: raw.createdAt || null,
          secretFree: raw.secretFree !== false,
          sizeBytes: stat.size,
          packageSha256: raw.bundle?.packageSha256 || null,
          manifest: raw.bundle?.manifest || null
        });
      } catch {
        backups.push({ backupId, label: '', createdAt: null, corrupt: true, sizeBytes: 0, manifest: null });
      }
    }
    backups.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return { backups };
  }

  async _readBackup(backupId) {
    const filePath = await this._resolveBackupFile(backupId);
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw makeError(404, 'BACKUP_NOT_FOUND', `Backup "${backupId}" was not found.`);
      }
      throw makeError(422, 'CORRUPT_BACKUP', `Backup "${backupId}" is unreadable or invalid JSON.`);
    }
    if (!raw?.bundle || typeof raw.bundle !== 'object') {
      throw makeError(422, 'CORRUPT_BACKUP', `Backup "${backupId}" is missing its export bundle.`);
    }
    return raw;
  }

  async previewRestore(backupId) {
    const raw = await this._readBackup(backupId);
    const preview = await this.exportService.previewImport(raw.bundle);
    return { backupId, label: raw.label || '', createdAt: raw.createdAt || null, ...preview };
  }

  async restoreBackup(backupId, { confirm = false, replaceExisting = false } = {}) {
    if (!confirm) {
      throw makeError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation (confirm: true) is required to restore.');
    }
    const raw = await this._readBackup(backupId);
    const result = await this.exportService.applyImport(raw.bundle, { confirm: true, replaceExisting });
    return { backupId, restored: true, ...result };
  }

  async deleteBackup(backupId, { confirmed = false } = {}) {
    if (!confirmed) {
      throw makeError(400, 'CONFIRMATION_REQUIRED', 'Explicit confirmation (confirm=true) is required to delete backup.');
    }
    const filePath = await this._resolveBackupFile(backupId);
    try {
      await fs.unlink(filePath);
      return { deleted: true, backupId };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw makeError(404, 'BACKUP_NOT_FOUND', `Backup "${backupId}" was not found.`);
      }
      throw err;
    }
  }
}
