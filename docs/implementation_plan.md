# Gargantuan — M4.2 Implementation Plan
## Provider Configuration, Local Provider & Automatic Model Discovery

**Baseline:** `main` @ `a4c4c36471ae4893b3e364e80ee0a8162662c3dc` (M4.1 complete, `88/88` tests PASS, `0` runtime deps).

## Minimal Integration Points
1. **Endpoint Validator (`providers/endpoint-validator.js`):**
   - Split policies by `endpointScope`: `'public_custom'` (HTTPS only, blocks loopback/private/link-local/embedded creds/query/hash) vs `'local'` (HTTP or HTTPS allowed strictly for loopback, plus private LAN when `allowLan: true`; public HTTP always rejected).
   - Add Anthropic Messages path normalizer (`normalizeAnthropicBaseUrl`, `buildAnthropicMessagesUrl`, `buildAnthropicModelsUrl`) avoiding `/v1/v1/messages`.
   - Add Ollama base URL normalizer (`buildOllamaChatUrl`, `buildOllamaTagsUrl`).
2. **Protocol Adapters:**
   - `providers/adapters/anthropic.js` — accept optional `fixedBaseUrl: null` so the same native Anthropic Messages implementation powers both `anthropic` (official fixed URL) and `anthropic_compatible` (custom HTTPS gateway). Zero OpenAI translation.
   - `providers/adapters/ollama.js` *(new)* — native Ollama API (`GET /api/tags`, `POST /api/chat`, `stream: false`, timeout/abort, clear unreachable errors).
   - `providers/adapters/openai-compatible.js` — accept `endpointScope` (`'public_custom' | 'local'`), `allowLan`, and optional `apiKey` (omit `Authorization` header when no key is supplied for local servers).
3. **Registry, Vault & Config Migration:**
   - `providers/registry.js` — register all 9 providers with explicit `category` (`official | custom | local`), `protocol`, `endpointScope`, `requiresBaseUrl`, `apiKeyOptional`.
   - `vault/envelope.js` — add `anthropic_compatible`, `ollama`, `local_openai_compatible` to `SUPPORTED_PROVIDERS` (no re-encryption, zero vault version change).
   - `providers/batch-parser.js` — add aliases for custom Anthropic, Ollama, and local OpenAI-compatible.
   - `providers/config-store.js` — idempotent `1.1.0 → 1.2.0` migration preserving all existing M4/M4.1 configs, pools, active credentials, selection modes, and model IDs; add `allowLan: false` for local providers.
4. **Orchestrator (`providers/orchestrator.js`):**
   - Allow `local` providers with `apiKeyOptional: true` to discover models, health-check, and generate without requiring vault unlock or an API key (optionally attaching key when configured + unlocked).
   - Add in-flight discovery deduplication + bounded 30s cache (no aggressive polling).
   - Return normalized `{ id, name? }` models without fabricating unavailable metadata.
   - Expose clear discovery error codes (`AUTH_FAILED`, `ENDPOINT_UNREACHABLE`, `RATE_LIMITED`, `DISCOVERY_UNSUPPORTED`, etc.).
5. **Searchable Model Selector & Grouped AI Settings UI (`ui/js/views/ai-settings.js`, `ui/styles/components.css`, `ui/i18n/{en,id}.json`):**
   - Group providers into Official / Custom Endpoints / Local Providers.
   - Add `allowLan` checkbox on local providers.
   - Replace plain text-only model input + 8-chip limit with a real keyboard-accessible **searchable model selector** showing the complete discovered list, automatic trigger when config becomes usable, refresh button, all status states, preserved selection on error, and manual fallback input.
6. **Tests & Verification:**
   - `tests/unit/m42.test.js` & `tests/integration/m42.test.js` (mocked fetch only, zero live API calls) + full M1–M4.1 regression + live Chrome desktop/mobile EN/ID dark/light check + `M4.2_REPORT.md` + focused commit.
