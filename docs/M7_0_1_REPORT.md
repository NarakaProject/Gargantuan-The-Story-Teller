# Gargantuan — M7.0.1 Report: Ordered Multi-Resource Locking, Conflict Re-Check & Transactional Rollback

**Verdict:** `M7.0.1 COMPLETE`  
**Starting Baseline:** Local `main` @ `3e4dbb0` (M6.0.2 hotfix, `155/155 PASS`) / Public `main` @ `9df826cd79d13fcd04160cd4e83d736f76921cdf`  
**Runtime Dependencies:** `0` (Node.js `>=22`, verified on `v26.15.1`)  
**External Provider API Calls During Tests:** None (deterministic mocked Ollama only).

## 1. Root Causes Fixed (`exports/service.js`)
1. **Unlocked / partial locking during multi-resource import:** `applyImport()` previously wrote Narrative Pack, character, and session files without holding affected locks, and only acquired `withSessionLock(sid)` afterward.
2. **Stale pre-lock conflict checks:** Conflict checks happened only during `validateAndPreview()`, before acquiring locks.
3. **Ignored invalid session reconciliation:** `applyImport()` pushed `rec.valid` into its return payload without treating `!rec?.found || !rec?.valid` (or reconciliation errors) as an import failure triggering rollback.
4. **Sequential per-resource snapshot locks:** `createExport({ scope: 'project' })` locked packs and sessions sequentially one at a time instead of holding all affected locks together for a consistent snapshot (and left character-only packs unlocked).
5. **macOS symlinked temp dir rollback tracking:** `_ensureDirTracked()` now resolves `realpath(rootPath)` so newly created subdirectories (`sessions/<id>/`, `narratives/<id>.docs/`) are tracked accurately and removed cleanly on rollback across symlinked roots (e.g., `/var` → `/private/var`).

## 2. Exact Changes
- **`exports/service.js`**
  - Added `_sortUniqueIds()` (case-insensitive deduplication matching `storage/pack-lock.js` key semantics) and `_extractAffectedResources()`.
  - Added `_withOrderedLocks(packIds, sessionIds, fn)` acquiring all affected `pack:*` locks ascending, then all affected `session:*` locks ascending, reusing the existing non-reentrant FIFO coordinators (`narrativeStore.lockCoordinator` and `sessionsStore.lockCoordinator`).
  - Updated `createExport({ scope: 'project' })` to discover all narrative, `.docs/`, character, and session IDs and hold all of their locks together while reading the snapshot.
  - Updated `applyImport()`:
    - Runs static `validateAndPreview()` first (zero disk mutation).
    - Acquires `_withOrderedLocks(packIds, sessionIds, ...)`.
    - Re-checks live disk existence and regular-file safety inside the held locks (`409 IMPORT_CONFLICT` if conflicts exist and `!replaceExisting`).
    - Snapshots exact `prevBuffer` before overwriting (no swallowed read errors), tracks newly created directories via `_ensureDirTracked()`, and writes atomically (`mode: 0o600`, `strictDirSync: true`).
    - Reconciles every imported session directly via `this.sessionsStore.loadAndReconcile(sid)` inside its **already-held lock** (never calls `withSessionLock()` recursively, avoiding FIFO self-deadlock).
    - Rejects `!rec || !rec.found || !rec.valid` with `422 IMPORTED_SESSION_INVALID`.
    - On any write or reconciliation error: restores every overwritten file byte-for-byte, unlinks every newly created file, removes newly created empty directories in reverse order, and rethrows.
- **`exports/backup-service.js`**
  - No code change required: `createBackup()` delegates to `exportService.createExport({ scope: 'project', includePreferences: true })` and `restoreBackup()` delegates to `exportService.applyImport()`, inheriting all locking, conflict re-check, reconciliation, and rollback guarantees.
- **`README.md` & `docs/*`**
  - Removed the contradictory `Export/Backup/Response Previewer (M7) remain planned / unimplemented` line from `README.md` and the obsolete `GET/POST /api/exports* → 501` line from `docs/ARCHITECTURE.md`; updated status and test counts across docs.

## 3. Deterministic Regression Tests Added
- **`tests/unit/m7-export.test.js`:**
  - `M7.0.1: acquires multi-resource locks in deterministic sorted order (packs asc, then sessions asc) without recursive session locking` (spies on `withPackLock`, verifies case-insensitive deduplication, asserts `withSessionLock` throws if called recursively, verifies acquire/reconcile/release order).
- **`tests/integration/m7.test.js`:**
  - `M7.0.1: blocks import on held session lock and held pack lock, re-checks conflicts inside lock, and creates consistent project snapshots under lock` (barrier/deferred promises, zero sleeps).
  - `M7.0.1: serializes concurrent gameplay submitTurn and summarization with import without tearing session history`.
  - `M7.0.1: rolls back overwritten files, removes newly created files & empty dirs on mid-import failure, invalid session reconciliation, and corrupt backup restore` (covers missing `metadata.json`/`state.json` → `422 IMPORTED_SESSION_INVALID`, throwing `loadAndReconcile()`, mid-write `EIO` rollback of overwritten file + newly created file + newly created `.docs/` dir, and `BackupService.restoreBackup()` rollback on corrupt session inside backup).

## 4. Verification Results
- **Syntax check:** `node --check exports/service.js exports/backup-service.js tests/unit/m7-export.test.js tests/integration/m7.test.js` → **PASS**
- **Full regression suite (`npm test`):** **`159/159 PASS`** (46 suites, 0 failed, 0 skipped)
- **Live Chrome verification (`http://127.0.0.1:4327`, mocked Ollama):** **`6/6 PASS`**
  - Desktop `1280×800` `#history` view, local backup creation (`M7.0.1 Check`) & restore preview, Response Previewer strict isolation (`#gameplay` remained at opening-only `1 turn`), EN/ID & Light/System switching, mobile `390×844` layout (zero horizontal overflow), **0** JS/CSP console errors, **82/82** HTTP `200`/`201` responses.

## 5. Residual Limitations
- Single-process scope only: in-memory FIFO coordinators serialize operations within one Node.js server process per `DATA_DIR`.
- Filesystem multi-file rollback is best-effort compensation (restoring captured buffers, unlinking new files, removing empty dirs), not an OS-level multi-file ACID transaction; sudden OS power loss mid-rollback could require manual backup restore.
