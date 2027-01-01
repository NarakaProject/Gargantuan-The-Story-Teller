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
