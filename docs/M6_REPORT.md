# Gargantuan — M6 Report: Streaming Narrative Output

**Verdict:** `M6 COMPLETE WITH DOCUMENTED LIMITATIONS`  
*(All 9 providers implement genuine native streaming, automated tests pass **148/148**, live Chrome confirmed genuine progressive provisional streaming UI with zero JS/CSP errors; interactive mid-stream Cancel/Switch clicks in Chrome DevTools MCP hit an MCP network/animation-stability wait timeout while SSE remained open and are verified deterministically via integration tests.)*

**Starting Baseline:** Local `main` @ `de6880c5d894498be069b225b2a38320ed18bd74` / Public `main` @ `fc5065395005e4ec65b4d9225a7eb1f80d87699e`  
**Runtime Dependencies:** `0` (Node.js `>=22`, verified on `v26.15.1`)  
**External Provider API Calls During Tests:** None (deterministic mocked transport only).

## 1. Architecture & Components Delivered
- **M6.0 — Bounded Streaming Parsers & Provider Adapters (`providers/stream-parsers.js`, `providers/adapters/*.js`, `providers/orchestrator.js`):**
  - Pure bounded UTF-8 SSE & NDJSON parsers enforcing `MAX_RESPONSE_BYTES` (`256 KiB`), fatal streaming `TextDecoder`, multi-byte UTF-8 split safety, CRLF/LF normalization, multi-event chunks, error events, malformed event rejection, unexpected EOF detection, usage tracking, and `AbortSignal` cleanup.
  - Added `generateStream()` to all 5 adapter factories (all 9 providers) while leaving `generate()` and `providers/safe-http.js` intact.
  - Added `ProviderOrchestrator.executeStructuredStream()` emitting normalized `{ type: 'start' | 'text_delta' | 'usage' | 'warning' | 'complete' | 'error' }` events without exposing credentials or headers. Never rotates credentials or falls back after emitting any `text_delta`. Explicit `deliveryMode: 'fallback_non_streaming'` when an adapter lacks `generateStream`.
- **M6.1 — Incremental Narrative JSON Extractor (`sessions/stream-extractor.js`):**
  - Deterministic state-machine scanner extracting only decoded top-level `"narration"` characters across arbitrary chunk boundaries (handling `\"`, `\\`, `\n`, `\r`, `\t`, `\b`, `\f`, `\uXXXX` + surrogate pairs, nested objects/arrays, optional ```` ```json ```` fence, and plain-prose pass-through). Never emits raw JSON, braces, or unvalidated `stateDelta`.
- **M6.2 & M6.3 — Shared Session Streaming Pipeline & SSE Transport (`sessions/service.js`, `server/index.js`):**
  - Extracted shared `_runOpeningPipeline()` and `_runTurnPipeline()` backing both existing non-streaming routes and new SSE routes:
    - `POST /api/sessions/:sessionId/opening/stream`
    - `POST /api/sessions/:sessionId/turns/stream`
  - SSE events: `generation_started`, `text_delta`, `generation_warning`, `generation_completed`, `generation_failed`, `generation_cancelled`.
  - Pre-header errors return normal HTTP JSON; post-header failures emit explicit SSE error/cancel events. Client disconnect aborts upstream provider generation immediately. Phase 2 preserves all M5.5/M5.5.1 checks (`historyRevision`, `activeLastTurnId`, `archived`, `idempotencyKey`, `parseNarrativeTurnOutput()`, `validateAndApplyStateDelta()`).
- **M6.4 — Reading-First Gameplay Streaming UI (`ui/js/api.js`, `ui/js/views/gameplay.js`, `ui/styles/components.css`, `ui/i18n/{en,id}.json`):**
  - `consumeSsePost()` parses `POST` SSE streams and fails with `STREAM_INTERRUPTED` if connection closes before a terminal event.
  - Dashed provisional card (`#streaming-turn-card`) updates `.turn-narration.textContent` via `requestAnimationFrame` batching (zero per-token full re-render), displays localized streaming vs fallback badge, smart auto-scrolls only near bottom, preserves textarea input until `generation_completed`, aborts on cancel or session/route switch (`streamToken` + `hashchange` guard), and includes full EN/ID keys.

## 2. Provider Streaming Capability Matrix

| Provider | Native Streaming | Protocol | Fallback Behavior | Automated Coverage |
|----------|------------------|----------|-------------------|--------------------|
| `groq` | **PASS** (mocked) | OpenAI-compatible SSE | Explicit `fallback_non_streaming` if disabled | `tests/unit/m6-providers.test.js` |
| `openai` | **PASS** (mocked) | OpenAI-compatible SSE | Explicit `fallback_non_streaming` if disabled | `tests/unit/m6-providers.test.js` |
| `openrouter` | **PASS** (mocked) | OpenAI-compatible SSE | Explicit `fallback_non_streaming` if disabled | `tests/unit/m6-providers.test.js` |
| `openai_compatible` | **PASS** (mocked) | OpenAI-compatible SSE (`safe-http.js`) | Explicit `fallback_non_streaming` if disabled | `tests/unit/m6-providers.test.js` |
| `local_openai_compatible` | **PASS** (mocked) | OpenAI-compatible SSE (`safe-http.js`, opt key) | Explicit `fallback_non_streaming` if disabled | `tests/unit/m6-providers.test.js` |
| `anthropic` | **PASS** (mocked) | Anthropic Messages SSE | Explicit `fallback_non_streaming` if disabled | `tests/unit/m6-providers.test.js` |
| `anthropic_compatible` | **PASS** (mocked) | Anthropic Messages SSE (`safe-http.js`) | Explicit `fallback_non_streaming` if disabled | `tests/unit/m6-providers.test.js` |
| `gemini` | **PASS** (mocked) | Gemini SSE (`:streamGenerateContent?alt=sse`) | Explicit `fallback_non_streaming` if disabled | `tests/unit/m6-providers.test.js` |
| `ollama` | **PASS** (mocked) | Ollama NDJSON (`stream: true`) | Explicit `fallback_non_streaming` if disabled | `tests/unit/m6-providers.test.js` + `tests/integration/m6-streaming.test.js` |

*(No live paid third-party provider APIs were invoked; all streaming tests ran deterministically against mocked transports.)*

## 3. Automated Test Results: **`148/148 PASS`** (0 fail)
- `npm run test:unit`: **105/105 PASS** (added `tests/unit/m6-providers.test.js` + `tests/unit/m6-extractor.test.js`)
- `npm run test:ui`: **3/3 PASS** (exact EN/ID key parity, strict CSP, responsive guards)
- `npm run test:integration`: **40/40 PASS** (added `tests/integration/m6-streaming.test.js`)

## 4. Live Chrome Verification (`127.0.0.1:4327`, mocked chunked Ollama)
- **PASS:** Streamed Opening Scene (`#1 · OPENING`, zero raw JSON, `Content-Type: text/event-stream; charset=utf-8`).
- **PASS:** All 4 modes streamed (`#2 · SAY`, `#3 · DO`, `#4 · EVENT`, `#5 · FREEFORM`), composer cleared only after completion.
- **PASS:** Mid-stream failure preserved `"Failure retry test"` in `#turn-input`, committed zero `PARTIAL_FAILURE_TEXT`, and Retry succeeded (`#9 · DO`).
- **PASS:** Live provisional streaming UI visually confirmed during 16.8s slow stream (dashed `provisional · streaming` card showing progressive `"SLOW_STREAM_TEXT: Word by word the fog parts over the ha"`, disabled composer preserving input, visible enabled `Cancel` button, zero raw JSON).
- **PASS:** Cache-bypass reload persisted all committed turns cleanly.
- **PASS:** EN ↔ ID (minor note: status pill renders raw `"active"`), Dark/Light themes, mobile `390×844` visual layout (zero horizontal overflow), **0** JS errors, **0** CSP violations, **0** unexpected 4xx/5xx across all 88 requests.
- **Tooling-limited in MCP:** Automated MCP `click()` on `Cancel` and `Sessions` timed out waiting for interactivity while the 16.8s SSE fetch stayed open (`evaluate_script` disabled by user config). Mid-stream cancellation/disconnect/race/archive behavior is verified deterministically in `tests/integration/m6-streaming.test.js`.

## 5. Persistence & Integrity Confirmation
- No partial turns committed on failure, cancellation, or disconnect.
- No unvalidated state deltas applied during streaming.
- No duplicate committed turns (`idempotencyKey` deduplication verified).
- Cancellation releases concurrency permits (`globalInFlight === 0`) and preserves state.
- Concurrency races & stale snapshot checks (`historyRevision`, `activeLastTurnId`, `archived`) preserved identically to non-streaming routes.
- Restart recovery retains all committed streamed turns and state flags.

## 6. Remaining Limitations & M7 Status
- No live third-party provider APIs called (mocked transport only).
- `regenerateLastTurn()` remains non-streaming; streaming covers opening scenes and `SAY`/`DO`/`EVENT`/`FREEFORM`.
- Mid-stream Cancel / Sessions clicks were blocked by Chrome DevTools MCP's interactivity wait timeout while SSE remained open (recommended manual human click spot-check).
- Session status pill renders raw English `"active"` / `"archived"` in ID mode.
- **M7** (export/re-import, backup/restore, Response Previewer) has **NOT** been started (`/api/exports*` returns `501 NOT_IMPLEMENTED`).
