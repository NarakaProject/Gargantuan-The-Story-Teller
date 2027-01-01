# Gargantuan — Current Implementation Status & Plan (M1–M5.5)

**Project:** Gargantuan — The Story Teller  
**Repository:** https://github.com/NarakaProject/Gargantuan-The-Story-Teller  
**Runtime:** Node.js `>=22` ESM (verified on `v26.15.1`), **0 runtime dependencies**, vanilla HTML/CSS/JS, loopback HTTP (`127.0.0.1:4310`).

## Completed Milestones
| Milestone | Scope | Key Local Checkpoints |
|-----------|-------|-----------------------|
| **M1** | Foundation: loopback HTTP server, security headers, atomic/JSONL storage, EN/ID shell, themes | `d79c654` |
| **M2 / v3.1** | Narrative Pack `1.1.0`, multi-document `.txt`/`.md` lossless sidecars, preview/confirm SHA-256, read leases & GC | `3c37c83`, `9b36051`, `b52db00` |
| **M3** | Deterministic Character Integration Engine, identity resolution, approval state machine, `SessionInitDraft` | `29ed310` |
| **M4** | Encrypted Credential Vault (scrypt, DEK/HKDF, AES-256-GCM, `manifestMac`), Groq & Gemini adapters, F1–F6 / M-01..M-05 | `2f2206d` |
| **M4.1** | BYOK completion: batch API-key import, credential pools, automatic rotation, OpenAI/OpenRouter/Anthropic/OpenAI-compatible | `a4c4c36` |
| **M4.2** | Custom Anthropic Messages-compatible endpoint, local Ollama & OpenAI-compatible providers, searchable model discovery (`1.2.0`) | `cc7b67a` |
| **M4.2.1** | Request-scoped DNS-pinned `providers/safe-http.js` SSRF hardening & Anthropic connectivity semantics | `c6cfa1a` |
| **M5.0–M5.4** | Task-neutral `executeStructured()`, document excerpts, persistent story sessions (`turns.jsonl`/`summaries.jsonl`), `SAY`/`DO`/`EVENT`/`FREEFORM`, `#gameplay` UI, continuity summarization, composer fix | `0119226`, `ba1548c`, `35b254c`, `50a8425`, `e0d7e3b`, `baa98eb` |
| **M5.5** | Narrative integrity hotfix: exact `S(n-1)` regeneration rollback, single-record `replacesTurnId` commit, continuity summary invalidation, `historyRevision` concurrency guards, `CharactersStore` shallow-copy fix, legacy recovery | `85f0765`, `a82aab5`, `9768cc0` |
| **M5.5.1** | Summary dependency integrity hotfix: `provenance.dependsOnSummaryIds`, transitive invalidation, fail-closed cycle/malformed checks, Phase 2 `409 SUMMARY_SNAPSHOT_STALE` snapshot guard | `f01d86c`, `31cb71e`, `de6880c` |
| **M6** | Streaming narrative output: native SSE/NDJSON streaming across all 9 providers, `executeStructuredStream()`, incremental JSON narration extractor, SSE session endpoints, reading-first provisional streaming UI | *(current branch)* |

## M5.5 Architectural Changes
1. **Deterministic State Reconstruction (`sessions/schema.js`):** Added `reconstructStateFromHistory()` replaying immutable `session.json` baseline + ordered active `turn` and `state_correction` records; added `historyRevision` and `activeLastTurnId` to state and metadata.
2. **Single-Record Atomic Commit & Recovery (`storage/sessions-store.js`):** `computeTurnHistory()` treats replacement `turn` records carrying `replacesTurnId` as the atomic commit point; `turn_superseded` without an existing replacement never drops the last turn; `regen_intent` is ignored for state/active turns; `loadAndReconcile()` deterministically rebuilds state when lag/supersession/revision mismatch occurs.
3. **Continuity Summary Invalidation (`storage/sessions-store.js`, `sessions/service.js`):** `filterValidSummaries()` checks explicit `summary_invalidated` markers, `provenance.turnIds` membership in `activeTurns`, and legacy `coveredSeqRange.endSeq`. Invalidated summaries never enter prompts and persist across restarts.
4. **Concurrency & Compatibility (`sessions/service.js`, `server/index.js`, `storage/characters-store.js`):** Regeneration accepts optional `{ idempotencyKey, expectedLastSeq }` (empty POST preserved), re-checks `archived`, `historyRevision`, and `activeLastTurnId` in Phase 2, persists manual state edits as `state_correction` records, and fixes shared default array mutation in `CharactersStore`.

## Deferred / Not Yet Implemented (Out of M6 Scope)
- **M7** (portable secret-free export/re-import, backup/restore, and Response Previewer — `/api/exports*` returns `501 NOT_IMPLEMENTED`).
- Branching timelines and semantic/vector retrieval remain deferred.
