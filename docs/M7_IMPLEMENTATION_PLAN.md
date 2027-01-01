# Gargantuan — M7 Implementation Plan

## Checkpoints
1. **M7.0 — Portable Secret-Free Export & Re-Import (`exports/service.js`)**
   - JSON bundle format (`gargantuan-export` `schemaVersion: '1.0.0'`) with per-entry SHA-256 checksums, full manifest `packageSha256`, base64-encoded lossless raw sidecar bytes, explicit scope (`'session'` or `'pack'` or `'project'`), and optional credential-free preferences.
   - API routes:
     - `POST /api/exports/create` — generate secret-free portable export bundle (never touches vault or `credentials`!).
     - `POST /api/exports/preview` — validate schema, version, checksums, safe paths, detect conflicts/duplicates; zero mutation.
     - `POST /api/exports/import` — requires `confirm: true` (and `replaceExisting: true` for conflicts), re-validates full bundle, writes atomically under locks, runs `loadAndReconcile()` to verify restored session integrity.
2. **M7.1 — Local Backup & Restore (`exports/backup-service.js`)**
   - Stored strictly inside `data/backups/` (`0700` dir / `0600` files, auto-ignored by Git), capturing a consistent secret-free snapshot of Narrative Packs + sidecars + characters/integrations/drafts + sessions + safe `settings.json`. Never touches `vault.enc.json` or `vault.enc.bak`.
   - API routes:
     - `GET /api/backups` — list local backups with metadata (id, createdAt, counts, sizeBytes, integrity flag).
     - `POST /api/backups` — create verified local backup snapshot.
     - `GET /api/backups/:backupId/preview` — verify full integrity & preview contents + conflicts against current data.
     - `POST /api/backups/:backupId/restore` — requires `confirm: true` (and `replaceExisting: true` to overwrite conflicting items), verifies checksums first, keeps pre-restore safety snapshot or fails cleanly without corrupting live data.
     - `DELETE /api/backups/:backupId?confirm=true` — remove a local backup safely.
3. **M7.2 — Response Previewer (`sessions/service.js` + `server/index.js`)**
   - `SessionsService.previewTurn(sessionId, { mode, input, signal })` reuses `loadAndReconcile()`, `_selectExcerptsForTurn()`, `buildNarrativePrompt()`, `providerOrchestrator.executeStructured()`, `parseNarrativeTurnOutput()`, and dry-run `validateAndApplyStateDelta()` on a cloned state copy — **zero writes, zero turn append, zero revision bump, zero summary invalidation!**
   - API route: `POST /api/sessions/:sessionId/preview` (supports `opening`, `say`, `do`, `event`, `freeform`).
4. **M7.3 — History, Export/Backup & Response Previewer UI (`ui/js/views/history.js`)**
   - Activate `#history` route in `ui/js/app.js` with three clean Warm Paper / Deep Ink tabs:
     - **Portable Export & Import** (select scope, download secret-free JSON bundle, upload/paste bundle, inspect preview & conflicts, confirm import).
     - **Local Backups** (create backup, list backups, preview restore + conflict counts, confirm restore, delete).
     - **Response Previewer** (select session + mode + prompt, generate isolated preview, inspect narration, dialogue, inferredMode, proposed state delta, significant events, continuity notes, warnings, provider diagnostics, raw-vs-parsed badge — clearly labeled read-only/non-committed!).
   - Full EN/ID parity in `ui/i18n/{en,id}.json`.
5. **M7.4 — Comprehensive Tests, Live Chrome Verification, Docs & Push**
   - `tests/unit/m7-export.test.js`
   - `tests/integration/m7.test.js`
   - Full `npm test` regression gate, live Chrome desktop + mobile EN/ID dark/light check, docs sync (`README.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/implementation_plan.md`, `docs/tasks.md`, `docs/walkthrough.md`, `docs/M7_REPORT.md`), coherent checkpoint commits, clean push.
