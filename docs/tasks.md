# Gargantuan - The Story Teller — Tasks Checklist

## Completed Milestones
- [x] **M1 — Foundation** (`d79c654`)
- [x] **M2 — Narrative Pack Foundation** (`3c37c83`)
- [x] **M2 — Flexible Narrative Import v3.1 & UI Fix** (`9b36051`, `b52db00`)
- [x] **M3 — Character Integration Engine** (`29ed310`)
- [x] **M4 — AI Provider Engine & Credential Vault** (`2f2206d`)
- [x] **M4.1 — BYOK Completion** (`a4c4c36`, `88/88` tests + Chrome PASS)

## M4.2 — Provider Configuration, Local Provider & Automatic Model Discovery
- [x] Phase 0: Read-only forensic audit, `implementation_plan.md`, `tasks.md`
- [x] Phase 1: Endpoint validator policies, vault/batch IDs, config migration (`1.1.0 -> 1.2.0`), registry metadata
- [x] Phase 2: Custom Anthropic Messages-compatible endpoint + model discovery
- [x] Phase 3: Ollama native adapter (`GET /api/tags`, `POST /api/chat`) + Local OpenAI-compatible adapter
- [x] Phase 4: Orchestrator optional-key local support, discovery dedup/cache, grouped UI & searchable model selector (EN/ID)
- [x] Phase 5: Deterministic M4.2 tests + full M1–M4.2 regression suite (`98/98` PASS)
- [x] Phase 6: Live Chrome desktop/mobile EN/ID dark/light verification (`6/6` PASS)
- [x] Phase 7: `M4.2_REPORT.md` & focused local commit

## M4.2.1 — Surgical Hotfix (DNS Rebinding & Anthropic Connectivity Semantics)
- [x] Hotfix A: DNS resolution validation + request-scoped socket-pinned `providers/safe-http.js`
- [x] Hotfix B: Separated Anthropic `healthCheck()` connectivity semantics + EN/ID warning UI
- [x] Tests (`108/108` PASS), live Chrome verification (`6/6` PASS), `M4.2.1_REPORT.md`, commit & public push

## M5.0–M5.4 — Interactive Narrative Runtime
- [x] M5.0: Task-neutral `executeStructured()` + `getDocumentExcerpts()` (`0119226`)
- [x] M5.1: Persistent sessions store, frozen baselines, recovery & `/api/sessions` CRUD (`ba1548c`)
- [x] M5.2: Turn pipeline, `SAY`/`DO`/`EVENT`/`FREEFORM`, budgeting & prose-only fallback (`35b254c`)
- [x] M5.4: Continuity summarizer, opt-in auto-summarize & 21-step E2E test (`50a8425`)
- [x] M5.3: Reading-first `#gameplay` UI, state drawer & session resume (`e0d7e3b`)
- [x] Live Chrome verification, composer textarea/disabled fix, docs update & public push (`115/115` PASS)

## M5.5 — Narrative Integrity Hotfix & Acceptance Audit
- [x] M5.5.1: Exact pre-turn `S(n-1)` regeneration rollback via `reconstructStateFromHistory()` + logged `state_correction` records
- [x] M5.5.2: Single-record atomic `replacesTurnId` commit order + deterministic `loadAndReconcile()` crash recovery across all interruption points
- [x] M5.5.3: Continuity summary invalidation (`summary_invalidated` + provenance turn ID check + legacy range check) & prompt exclusion
- [x] M5.5.4: `historyRevision` + `activeLastTurnId` concurrency guards, regeneration `idempotencyKey`, mid-flight archive rejection & `CharactersStore` shallow-copy fix
- [x] M5.5.5: Pre-M5.5 legacy session compatibility & migration recovery verification
- [x] M5.5.6: Synchronize `README.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/implementation_plan.md`, `docs/tasks.md`, `docs/M5_REPORT.md`, and add `docs/M5.5_REPORT.md`
- [x] M5.5.7: Full automated (`126/126`) + live Chrome verification (`7/7`), coherent commits, and clean public push

## M5.5.1 — Summary Dependency Integrity Hotfix
- [x] Problem A: Persist `provenance.dependsOnSummaryIds`, fail-closed dependency/cycle checks, fixed-point transitive invalidation in `filterValidSummaries()` and `regenerateLastTurn()`
- [x] Problem B: Capture deterministic summary snapshot identity and reject stale/concurrent commits in Phase 2 (`409 SUMMARY_SNAPSHOT_STALE`)
- [x] Regression matrix A–H (`92` unit + `3` UI + `38` integration = `133/133 PASS`)
- [x] Live Chrome verification (`5/5` groups / `11/11` criteria), `docs/M5.5.1_REPORT.md`, commit, and public push

## M6 — Streaming Narrative Output
- [x] Read-only audit (`docs/M6_ARCHITECTURE_AUDIT.md`, `docs/M6_IMPLEMENTATION_PLAN.md`, `docs/M6_TASKS.md`)
- [x] M6.0: Bounded SSE/NDJSON parsers, native `generateStream()` on all 9 providers, `ProviderOrchestrator.executeStructuredStream()`
- [x] M6.1: Deterministic incremental `"narration"` JSON extractor (`sessions/stream-extractor.js`)
- [x] M6.2 & M6.3: Shared two-phase session streaming pipeline + SSE routes (`/opening/stream`, `/turns/stream`)
- [x] M6.4: Streaming UI in `#gameplay`, batched DOM updates, smart auto-scroll, cancel/retry/session-switch isolation, EN/ID keys
- [x] M6.5 Automated tests: `105` unit + `3` UI + `40` integration = `148/148 PASS`
- [x] Live Chrome verification (5 PASS + live provisional card confirmed; MCP click timeout on open SSE documented), `docs/M6_REPORT.md`, commits, and clean public push

## M6.0.1 — Cancellation-vs-Commit Race Hotfix
- [x] Recheck `signal.aborted` inside Phase 2 `withSessionLock()` in both opening and turn pipelines (`c6437ec`)
- [x] Deterministic barrier-synchronized regression tests (`149/149 PASS`) & `docs/M6_0_1_REPORT.md`

## M7 — Export/Re-Import, Backup/Restore & Response Previewer
- [x] B1: Read-only audit (`docs/M7_ARCHITECTURE_AUDIT.md`, `docs/M7_IMPLEMENTATION_PLAN.md`, `docs/M7_TASKS.md`)
- [x] M7.0: Portable secret-free export/re-import (`exports/service.js` + `/api/exports/*`)
- [x] M7.1: Local backup & restore (`exports/backup-service.js` + `/api/backups/*`)
- [x] M7.2: Isolated Response Previewer (`SessionsService.previewTurn()` + `/api/sessions/:id/preview`)
- [x] M7.3: `#history` UI view (`ui/js/views/history.js`), EN/ID keys, overview roadmap updated
- [x] M7.4 Automated tests: `107` unit + `3` UI + `44` integration = `154/154 PASS`
- [x] Live Chrome verification (`5/5 PASS`), `docs/M7_REPORT.md`, commits, and clean public push

## M6.0.2 — Final Pre-Append Cancellation Boundary Fix
- [x] Final synchronous `if (signal?.aborted)` immediately before `appendTurn()` in both opening and turn pipelines (`3e4dbb0`)
- [x] Deterministic `loadAndReconcile()` abort regression test (`155/155 PASS`) & `docs/M6_0_2_REPORT.md`

## M7.0.1 — Ordered Multi-Resource Locking & Transactional Rollback Hotfix
- [x] `_sortUniqueIds()`, `_extractAffectedResources()`, `_withOrderedLocks()`, `_ensureDirTracked()` (`realpath` root safe) in `exports/service.js`
- [x] Hold all affected pack/session locks together in `createExport({ scope: 'project' })` and `applyImport()` (inherited by `BackupService`)
- [x] Re-check live conflicts inside held locks, reconcile via direct `loadAndReconcile(sid)` (no recursive FIFO lock), fail with `422 IMPORTED_SESSION_INVALID` & roll back bytes/files/empty dirs on any error
- [x] Deterministic barrier-based regression tests (`159/159 PASS`), live Chrome verification (`6/6 PASS`), `README.md` contradiction removed, `docs/M7_0_1_REPORT.md` added
