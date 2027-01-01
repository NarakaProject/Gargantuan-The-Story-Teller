# Gargantuan — M6 Implementation Plan (Streaming Narrative Output)

## Checkpoints
1. **M6.0 — Provider-Neutral Streaming Contract & Native Adapters**
   - `providers/stream-parsers.js` *(new)*: Pure bounded UTF-8 SSE & NDJSON parsers enforcing `MAX_RESPONSE_BYTES` (`256 KiB`), `AbortSignal`, split UTF-8 chunks, multiple events per chunk, error events, malformed event errors, unexpected EOF detection, and usage extraction.
   - `providers/adapters/{groq,gemini,openai-compatible,anthropic,ollama}.js`: Add `generateStream()` with native protocol support and flip `capabilities.streaming` to `true`. Keep `generate()` unchanged.
   - `providers/orchestrator.js`: Add `executeStructuredStream()` emitting normalized `{ type: 'start' | 'text_delta' | 'usage' | 'warning' | 'complete' | 'error', ... }` events with zero secret leakage, full credential rotation (only before first delta!), concurrency permits, vault leases, timeouts, and explicit non-streaming fallback when `generateStream` is unavailable.
2. **M6.1 — Structured Narrative Streaming Extractor**
   - `sessions/stream-extractor.js` *(new)*: Small deterministic state-machine scanner tracking JSON depth/keys/string-escapes (`\"`, `\\`, `\n`, `\r`, `\t`, `\b`, `\f`, `\uXXXX` + surrogate pairs) across arbitrary chunk boundaries to emit ONLY decoded `"narration"` deltas. Handles optional outer ```` ```json ```` fence cleanly and never exposes raw JSON, braces, or unvalidated `stateDelta`. Plain prose (clearly not starting with `{` or fence) is buffered conservatively for the first few chars and streamed safely once confirmed non-JSON.
3. **M6.2 & M6.3 — SSE Transport & Shared Session Streaming Pipeline**
   - `sessions/service.js`: Extract shared commit/prep helpers for `generateOpening()` and `submitTurn()`, add `generateOpeningStream()` and `submitTurnStream()` reusing identical two-phase locking, prompt builder, `parseNarrativeTurnOutput()`, `validateAndApplyStateDelta()`, `idempotencyKey`, `historyRevision` / `activeLastTurnId`, `archived` check, and append-only JSONL commit.
   - `server/index.js`: Add additive SSE endpoints `POST /api/sessions/:sessionId/opening/stream` and `POST /api/sessions/:sessionId/turns/stream` with proper pre-header HTTP errors vs post-header SSE events (`generation_started`, `text_delta`, `generation_warning`, `generation_completed`, `generation_failed`, `generation_cancelled`), disconnect abort, and clean stream termination.
4. **M6.4 — Reading-First Gameplay Streaming UI**
   - `ui/js/api.js`: Add `consumeSseStream()` helper using `fetch()` + `ReadableStream` SSE framing parser with `AbortSignal` (zero dependencies; supports `POST` JSON bodies + strict same-origin headers).
   - `ui/js/views/gameplay.js` & `ui/styles/components.css` & `ui/i18n/{en,id}.json`: Progressive provisional turn card with `requestAnimationFrame`-batched `textContent` updates, subtle streaming indicator + native/fallback label, Cancel button, smart auto-scroll (only when already near bottom), session-switch abort isolation, safe input preservation until `generation_completed`, retry on failure/interruption, full EN/ID keys.
5. **M6.5 — Tests, Live Chrome Verification, Docs & Push**
   - `tests/unit/m6-providers.test.js`: SSE/NDJSON parsers, all 9 provider streaming behaviors, UTF-8/escape splits, limits, abort, rotation, fallback.
   - `tests/unit/m6-extractor.test.js`: Incremental narration extractor, escapes, Unicode, fences, prose fallback, forbidden keys.
   - `tests/integration/m6-streaming.test.js`: All 20 session/SSE scenarios (opening, SAY/DO/EVENT/FREEFORM, commit, cancel, mid-stream error, disconnect, duplicate, concurrent, archive mid-flight, stale snapshot, retry, restart, recovery, non-streaming compat).
   - Live Chrome verification with deterministic mocked Ollama streaming (`127.0.0.1:4327`).
   - Update `README.md`, `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/implementation_plan.md`, `docs/tasks.md`, `docs/walkthrough.md`, and add `docs/M6_REPORT.md`.
