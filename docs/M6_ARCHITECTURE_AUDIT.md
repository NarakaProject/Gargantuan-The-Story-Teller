# Gargantuan — M6 Architecture Audit (Streaming Narrative Output)

**Mode:** Read-Only Baseline Inspection (pre-implementation gate)  
**Local Baseline:** `main` @ `de6880c5d894498be069b225b2a38320ed18bd74` (M5.5.1 complete, `133/133` tests PASS)  
**Public Baseline:** `main` @ `fc5065395005e4ec65b4d9225a7eb1f80d87699e`  
**Runtime:** Node.js `>=22` ESM, vanilla HTML/CSS/JS, **0 runtime dependencies**.

## 1. Existing Provider Adapters Audit

All **9 registered providers** in `providers/registry.js` are backed by **5 adapter factories**. Currently, **every** adapter declares `capabilities.streaming: false` and implements only non-streaming `generate()`.

| Provider ID | Adapter Factory | Endpoint Scope | Current `streaming` | Native Streaming Protocol | Usage Metadata in Stream |
|-------------|----------------|----------------|---------------------|---------------------------|--------------------------|
| `groq` | `adapters/groq.js` | Official (`https://api.groq.com/openai/v1/chat/completions`) | `false` | OpenAI-compatible SSE (`stream: true`, `data: {...}`, `[DONE]`) | `x_groq.usage` / `usage` on final chunk |
| `openai` | `adapters/openai-compatible.js` | Official (`https://api.openai.com/v1/chat/completions`) | `false` | OpenAI-compatible SSE (`stream: true`, optional `stream_options.include_usage`) | `usage` on final chunk |
| `openrouter` | `adapters/openai-compatible.js` | Official (`https://openrouter.ai/api/v1/chat/completions`) | `false` | OpenAI-compatible SSE | `usage` on final chunk |
| `openai_compatible` | `adapters/openai-compatible.js` | `public_custom` (`safe-http.js`) | `false` | OpenAI-compatible SSE | Optional (`usage` if emitted) |
| `local_openai_compatible` | `adapters/openai-compatible.js` | `local` (`safe-http.js`, optional key) | `false` | OpenAI-compatible SSE | Optional (`usage` if emitted) |
| `anthropic` | `adapters/anthropic.js` | Official (`https://api.anthropic.com/v1/messages`) | `false` | Anthropic Messages SSE (`event: message_start / content_block_delta / message_delta / message_stop / error`) | `message_start.usage.input_tokens` + `message_delta.usage.output_tokens` |
| `anthropic_compatible` | `adapters/anthropic.js` | `public_custom` (`safe-http.js`) | `false` | Anthropic Messages SSE | Optional (same event fields) |
| `gemini` | `adapters/gemini.js` | Official (`.../models/<id>:streamGenerateContent?alt=sse`) | `false` | Gemini SSE (`data: {...}` with `candidates[].content.parts[].text`) | `usageMetadata` on final chunk |
| `ollama` | `adapters/ollama.js` | `local` (`safe-http.js`, optional key) | `false` | Ollama NDJSON (`stream: true`, newline-delimited JSON objects until `done: true`) | `prompt_eval_count` / `eval_count` on `done: true` |

> **Important compatibility note:** `providers/adapters/openai-compatible.js` should NOT force `stream_options: { include_usage: true }` on arbitrary third-party compatible servers because some gateways reject unknown fields. Send standard `stream: true` and capture `usage` whenever present.

## 2. Orchestrator & HTTP Transport Findings
- `providers/orchestrator.js`: `executeStructured()` cleanly handles provider lookup, vault lock checks, optional-key local execution, pool selection/cursor advance, concurrency permits (`MAX_PER_PROVIDER = 2`, `MAX_GLOBAL = 4`), `attemptTimeoutMs` (`45s`) / `totalDeadlineMs` (`75s`), `AbortSignal` composition, credential leases (`withCredential`), health/cooldown tracking, and bounded retries. **M6 should add `executeStructuredStream()` alongside it without modifying `executeStructured()` or M3's `generate()`.**
- `providers/safe-http.js`: Already returns a standard `Response` backed by `Readable.toWeb(res)` with DNS pinning, `agent: false`, `rejectUnauthorized: true`, redirect rejection, and abort-driven `res.destroy()`. Native streaming works over it with zero changes!
- `providers/contract.js`: `readBoundedUtf8Stream()` already enforces `MAX_RESPONSE_BYTES` (`256 KiB`) for non-streaming reads. For streaming, add reusable bounded UTF-8 SSE & NDJSON line-stream readers honoring the same `256 KiB` cap and `AbortSignal`.
- `sessions/service.js`: `generateOpening()`, `submitTurn()`, and `regenerateLastTurn()` use clean Phase 1 (lock → validate → prompt) → Network I/O (no lock) → Phase 2 (lock → revalidate → parse → delta validate → persist) separation. Extract shared Phase 1/Phase 2 helpers so non-streaming and streaming routes share **exact** prompt building, parsing, validation, idempotency, summary validity, and persistence.
- `sessions/turn-parser.js`: `parseNarrativeTurnOutput()` parses `{ narration, dialogue, sceneUpdate, locationUpdate, stateDelta, characterKnowledgeChanges, significantEvents, continuityNotes, inferredMode }` or falls back safely to `parseMode: 'prose_fallback'`. **No raw JSON may ever be shown during streaming** — we need a small deterministic incremental JSON string extractor (`sessions/stream-extractor.js`) that streams only the decoded value of `"narration"` (handling split UTF-8 bytes, split `\\`, `\"`, `\n`, `\uXXXX` escapes) and never leaks incomplete JSON or unvalidated state deltas. If a response starts as plain prose (not `{` / code-fenced `{`), it can conservatively buffer until it knows it's not JSON or stream safely after confirming plain prose.
- `server/index.js`: Uses raw `node:http` router, so SSE (`Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`) fits natively with zero dependencies.
- `ui/js/views/gameplay.js` & `ui/js/api.js`: Vanilla DOM builder (`el()`), `textContent`-only rendering (CSP compliant, zero HTML injection), EN/ID parity via `ui/i18n/{en,id}.json`. We can insert a single lightweight provisional turn card element and update its `.turn-narration` `textContent` via `requestAnimationFrame`-batched DOM writes — avoiding full view re-renders per token!

## 3. Smallest Viable Design Decision
- Add `providers/stream-parsers.js` with pure SSE and NDJSON bounded streaming decoders (`streamOpenAiSse`, `streamAnthropicSse`, `streamGeminiSse`, `streamOllamaNdjson`).
- Add `generateStream({ ..., onEvent })` to all 5 adapter factories (setting `capabilities.streaming: true`) — keeping `generate()` untouched.
- Add `executeStructuredStream()` to `ProviderOrchestrator` with explicit fallback (`deliveryMode: 'stream' | 'fallback_non_streaming'`) ONLY before any `text_delta` is emitted when an adapter lacks `generateStream`.
- Add `sessions/stream-extractor.js` — deterministic JSON string scanner extracting decoded `"narration"` characters progressively (plus plain-prose pass-through when clearly non-JSON).
- Add additive SSE routes:
  - `POST /api/sessions/:sessionId/opening/stream`
  - `POST /api/sessions/:sessionId/turns/stream`
  - (Keep existing non-streaming routes untouched and 100% compatible!)
- Keep zero runtime dependencies, zero M7 work, zero UI redesign, zero new provider vendors.
