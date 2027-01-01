# Gargantuan — M5.0–M5.4 Full Narrative Runtime Report

**Verdict:** `M5 COMPLETE`  
**Starting Baseline:** Local `main` @ `c7196d8` (after M4.2.1 `c6cfa1a` / public `a482ae6`, docs reorganized under `docs/` at public `752d6c0`)  
**Runtime Dependencies:** `0` (Node.js `>=22`, verified on `v26.15.1`)  
**Real External Provider API Calls Made During Tests:** None (all automated and browser tests used deterministic mocked providers).

## Checkpoints Delivered

| Checkpoint | Local Commit | Scope |
|------------|-------------|-------|
| **M5.0** | `0119226` | Task-neutral `ProviderOrchestrator.executeStructured()` + bounded read-only `getDocumentExcerpts()` sidecar reader with deterministic scoring, UTF-8-safe truncation, provenance, and `excerptSha256`. |
| **M5.1** | `ba1548c` | Persistent story session engine (`sessions/schema.js`, `storage/sessions-store.js`, `sessions/service.js`), immutable frozen baseline (`session.json`), mutable `metadata.json`, authoritative `state.json`, append-only checksummed `turns.jsonl` / `summaries.jsonl` (first runtime consumer of `storage/jsonl.js`), deterministic crash recovery, and `/api/sessions` CRUD routes (replacing `501` stub). |
| **M5.2** | `35b254c` | Narrative turn pipeline (`sessions/turn-parser.js`, `sessions/prompt-builder.js`), opening scene generation (manual or AI, never auto-run on draft creation), `SAY` / `DO` / `EVENT` / `FREEFORM` operational modes, configurable context budgeting (default `48 KiB`), two-phase lock + `idempotencyKey` deduplication, optimistic `expectedLastSeq` checks, prose-only fallback (D3), `regenerateLastTurn()` preserving superseded records in audit log. |
| **M5.4** | `50a8425` | Session-scoped continuity summarization (`sessions/summarizer.js`, `POST /api/sessions/:sessionId/summarize`), manual baseline + opt-in non-blocking `autoSummarize` (default `false`), append-only `summaries.jsonl`, session-scoped `characterKnowledgeDelta`, and 21-step E2E acceptance scenario (`tests/integration/m5-e2e.test.js`). |
| **M5.3** | `e0d7e3b` | Reading-first Warm Paper / Deep Ink `#gameplay` view (`ui/js/views/gameplay.js`), `Start Story` handoff from `#new-session` `SessionInitDraft`, quiet visual distinction for `OPENING`/`SAY`/`DO`/`EVENT`/`FREEFORM`, collapsible Story State & Continuity drawer (with manual state correction and summary controls), session switcher/archive/resume/delete, EN/ID parity, responsive mobile layout. |
| **M5 UI Fix** | `baa98eb` | Live Chrome verification caught 2 real composer bugs (`<textarea>` `.value` vs `setAttribute` in `ui/js/dom.js`, and live `#submit-turn-btn` `.disabled` sync in `ui/js/views/gameplay.js`); fixed and re-verified `5/5 PASS` in Chrome. |
| **M5.5 Hotfix** | `85f0765` | Pre-turn `S(n-1)` regeneration rollback, single-record `replacesTurnId` atomic commit recovery, continuity summary invalidation, `historyRevision` concurrency guards, `state_correction` replay, and `CharactersStore` shallow-copy fix (`126/126 PASS`). |
| **M5.5.1 Hotfix** | *(see [M5.5.1_REPORT.md](./M5.5.1_REPORT.md))* | Explicit `dependsOnSummaryIds` provenance, transitive summary invalidation, fail-closed cycle/malformed checks, and Phase 2 `409 SUMMARY_SNAPSHOT_STALE` commit guards (`133/133 PASS`). |

## Runtime Flow & Data Separation

```text
SessionInitDraft / Approved Legacy Baseline
  -> POST /api/sessions
     -> session.json   (IMMUTABLE frozen world, character, approved integration, doc excerpts + hashes)
     -> metadata.json  (mutable title, status, autoSummarize, turn counters)
     -> state.json     (authoritative mutable location, scene, present chars, objectives, events, flags, characterKnowledgeDelta)
     -> turns.jsonl    (append-only checksummed turn log via storage/jsonl.js; superseded records retained)
     -> summaries.jsonl (append-only continuity summaries; subordinate to authoritative state.json)

Player Turn (SAY | DO | EVENT | FREEFORM)
  -> Phase 1 (session lock): validate, dedupe idempotencyKey, check expectedLastSeq, load state + summaries + excerpts, build budgeted prompt, release lock
  -> Provider Execution (no lock): ProviderOrchestrator.executeStructured() (all 9 providers, pools, rotation, DNS-pinned fetch)
  -> Parse & Validate: parseNarrativeTurnOutput() (structured JSON or safe prose-only fallback with zero unvalidated deltas)
  -> Phase 2 (session lock): re-verify sequence, validateAndApplyStateDelta(), append turns.jsonl, write state.json & metadata.json
```

Source Narrative Packs (`data/narratives/`) and approved character definitions (`data/characters/`) are **never mutated** by story turns, knowledge updates, or summaries.

## Verification Results (Actual Runs)

- **Automated Tests: `115/115 PASS`**
  - Unit (`npm run test:unit`): **80/80 PASS** (includes `tests/unit/m50.test.js`, `tests/unit/m52.test.js`).
  - UI Hygiene (`npm run test:ui`): **3/3 PASS** (exact EN/ID key parity, strict CSP, responsive guards).
  - Integration (`npm run test:integration`): **32/32 PASS** (includes `tests/integration/m51.test.js` & 21-step `tests/integration/m5-e2e.test.js` with failure paths: provider outage, duplicate idempotency, poisoned JSON rejection, prose-only fallback, failed summarization, deleted original Narrative Pack, restart & resume).
  - Updated `tests/integration/server.test.js` M1 expectation (`/api/sessions` is now live; `/api/exports` remains `501 NOT_IMPLEMENTED` for M7).
- **Live Browser Verification (Chrome, `127.0.0.1:4325`, deterministic mocked Ollama):**
  - Initial pass caught 2 real bugs (Check 3 live button enable & Check 5 `<textarea>` visible draft on re-render); Checks 1, 2, 4, 6, 7 passed.
  - After fixing `ui/js/dom.js` (`node.value` / `node.checked`) and `ui/js/views/gameplay.js` (live `.disabled` sync), re-verification passed **5/5** (`#submit-turn-btn` enables immediately, mode switch preserves visible draft, 503 error banner + visible draft + Retry succeeds cleanly, clears input after persistence, **0** JS errors, **0** CSP violations).
  - Mobile `390×844` Dark mode + Bahasa Indonesia verified with zero horizontal overflow.

## Known Limitations (Non-Blocking)
- Real third-party provider APIs were not called during automated or browser verification (mocked providers only).
- Non-streaming responses only; streaming tokens remain deferred.
- Linear turn log only (branching story forks and M7 portable export/backup/Response Previewer remain deferred).
- Deterministic keyword/section excerpt matching only (no embeddings or vector database).
- Editing/deleting source packs does not break existing sessions because `session.json` stores a self-contained frozen baseline snapshot.

## Manual Verification Guide
1. Start the server (`npm start`) and open `http://127.0.0.1:4310`.
2. Configure a provider under **AI Settings** (`#ai-settings`) — e.g. unlock vault + add an API key, or configure local Ollama (`http://localhost:11434`, no key required).
3. Inspect or import a Narrative Pack under **Library** (`#library`).
4. In **New Session** (`#new-session`), select/create a character, approve an integration (or confirm legacy baseline), create a `SessionInitDraft`, and click **Start Story**.
5. In **Gameplay** (`#gameplay`), click **Generate Opening Scene** (or write a custom opening).
6. Submit turns across **Say**, **Do**, **Event**, and **Freeform**.
7. Open **Story State**, review location/objectives/events/learned knowledge, optionally click **Edit State**, and click **Summarize Now**.
8. Restart the server (`Ctrl+C`, then `npm start`), reopen `#gameplay`, click **Resume**, and continue playing.
