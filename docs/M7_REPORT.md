# Gargantuan — M7 Report: Portable Export/Re-Import, Local Backup/Restore & Response Previewer

**Verdict:** `M7 COMPLETE`  
**Starting Baseline:** Local `main` @ `c6437ec` (M6.0.1 hotfix, `149/149 PASS`) / Public `main` @ `f5aec9c110e209252ec6f673399dea399446fcc8`  
**Runtime Dependencies:** `0` (Node.js `>=22`, verified on `v26.15.1`)  
**External Provider API Calls During Tests:** None (deterministic mocked Ollama only).

## 1. Capabilities Delivered

### M7.0 — Portable Secret-Free Export & Re-Import (`exports/service.js`)
- Versioned allowlist bundle format (`gargantuan-export`, `schemaVersion: '1.0.0'`, `32 MiB` decoded ceiling) supporting `project`, `pack`, and `session` scopes.
- Preserves Narrative Packs (`1.1.0`), lossless base64 raw `.docs/` sidecars, characters, immutable integration revision chains, `SessionInitDraft`, session baselines, metadata, authoritative state, `turns.jsonl`, `summaries.jsonl` (including M5.5.1 `dependsOnSummaryIds` provenance), and optional sanitized preferences (`uiLanguage`, `theme`, and credential-free endpoint settings).
- **Strict secret exclusion:** Vault files (`vault.enc.json`, `vault.enc.bak`), API keys, master secrets, ciphertext, and `activeCredentialId` references never enter exports; preference payloads are also scanned for provider token patterns.
- **Validation & recovery:** Per-entry and full-package SHA-256 verification, strict path allowlist (blocking `..`, `\`, `\0`, `vault`, `credentials`, `backups`, and symlinks), malformed JSON entry rejection, zero-mutation preview (`POST /api/exports/preview`), explicit `confirm: true` + `replaceExisting: true` conflict gate (`409 IMPORT_CONFLICT`), best-effort rollback of overwritten files on write error, and automatic `loadAndReconcile()` check on imported sessions.

### M7.1 — Local Secret-Free Backup & Restore (`exports/backup-service.js`)
- Stored strictly inside `<dataDir>/backups/` (`0700` dir / `0600` files, ignored by Git), reusing `ExportService` allowlist packaging and validation.
- Endpoints: `GET/POST /api/backups`, `GET /api/backups/:backupId/preview`, `POST /api/backups/:backupId/restore`, `DELETE /api/backups/:backupId?confirm=true`.
- Keeps existing encrypted vault backup (`vault.enc.bak`) strictly separate — ordinary narrative backups never contain vault secrets.

### M7.2 — Isolated Response Previewer (`sessions/service.js`)
- `SessionsService.previewTurn()` (`POST /api/sessions/:sessionId/preview`) reuses `loadAndReconcile()`, `_selectExcerptsForTurn()`, `buildNarrativePrompt()`, `providerOrchestrator.executeStructured()`, `parseNarrativeTurnOutput()`, and dry-run `validateAndApplyStateDelta()` on a deep-cloned state copy.
- Supports all 5 modes (`opening`, `say`, `do`, `event`, `freeform`), prose-only fallback, malformed output rejection, failure handling, and cancellation.
- **Zero mutation guarantee:** Never appends to `turns.jsonl`, never writes `state.json`/`metadata.json`, never bumps `historyRevision`, and never invalidates summaries.

### M7.3 — `#history` UI (`ui/js/views/history.js`)
- Activated `#history` route in `ui/js/app.js` with Warm Paper / Deep Ink styling across three tabs: **Export & Import**, **Local Backups**, and **Response Previewer**.
- Updated `ROADMAP` to mark M6 and M7 active, added full matching EN/ID keys in `ui/i18n/{en,id}.json`, rendered all imported/generated content strictly via `textContent`.

## 2. Verification Results

### Automated Regression Suite: **`154/154 PASS`** (0 failures)
- `npm run test:unit`: **107/107 PASS** (added `tests/unit/m7-export.test.js`)
- `npm run test:ui`: **3/3 PASS** (exact EN/ID parity, strict CSP, responsive guards)
- `npm run test:integration`: **44/44 PASS** (added `tests/integration/m7.test.js` covering C1 export/import round trip + secret exclusion + conflict/tamper/restart, C2 backup/restore + corrupt/delete/restart, C3 previewer all modes + prose fallback + bad delta + failure + strict zero-mutation check; updated obsolete `/api/exports` `501` test in `server.test.js` to assert `404` on unknown API routes).

### Live Chrome Verification (`127.0.0.1:4327`, mocked Ollama): **`5/5 PASS`**
1. **Overview Roadmap — PASS:** M1–M7 show `Active`; M8–M9 show `Planned`; `#history` navigation works.
2. **Export & Import — PASS:** `POST /api/exports/create` returned `200` (`secretFree: true`, `gargantuan-export` v`1.0.0`); pasting `{"format":"wrong"}` blocked import with 4 explicit errors and disabled `Confirm Import`.
3. **Local Backups — PASS:** Created `"Before edits"` (`7 files · 23675 B`), previewed restore (`valid:true · conflicts:7`, explicit conflict checkbox gating `Confirm Restore`), cancelled cleanly.
4. **Response Previewer Isolation — PASS:** Returned `structured_json · committed:false` (`PREVIEW_PROSE`, dialogue, dry-run delta `preview_only_flag: true`, events, diagnostics); `#gameplay` confirmed session remained at **1 turn** with zero appended preview turn.
5. **EN/ID, Dark/Light, Mobile `390×844` & Console — PASS:** Verified ID labels (no raw keys), Dark/Light themes, mobile `390×844` visual layout (zero horizontal overflow), **0** JS errors, **0** CSP violations, **0** 4xx/5xx across all 84 requests.

## 3. Remaining Minor Limitations
- Minor cosmetic labels outside `#history` still reflect older milestones (sidebar badge `"M5 · Narrative Engine"`, Overview `"ACTIVE MILESTONE"` `"M4"`, Overview roadmap subtitle mentioning M1–M4).
- M6 live Chrome mid-stream Cancel/Sessions clicks remain MCP-timeout-limited (verified deterministically by `m6-streaming.test.js` + M6.0.1 race test).
- No live third-party provider APIs were called during automated or browser tests (all mocked transports).
- Cloud sync, multiplayer, branching timelines, and semantic/vector retrieval remain out of scope / unimplemented.
