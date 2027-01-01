# Security Policy & Architecture

## 1. Active Protections (M1–M7)
- **Loopback-only HTTP server** (`127.0.0.1`, `::1`, `localhost`), `Host`/`Origin`/`Sec-Fetch-Site` validation, strict CSP (`connect-src 'self'`, `script-src 'self'`), `nosniff`, `DENY`, `no-referrer`, `CORP: same-origin`, `Cache-Control: no-store` on API JSON.
- **Credential Vault (M4):**
  - Async `crypto.scrypt` (`N=131072`, `r=8`, `p=1`, `maxmem=320 MiB`, strict bounds before KDF execution).
  - Random 256-bit DEK + HKDF-SHA256 subkeys (`recordKey`, `manifestKey`) + AES-256-GCM (`12B` random nonce per encrypt) + immutable record AAD + full-vault `manifestMac` (**F1**).
  - Single-owner `activeCredentialId` in `providers.json` (**F2**); single-flight vault mutex; coalesced `lock()` with in-flight lease draining and session abort (**F6**); generic `401 VAULT_UNLOCK_FAILED` (no secret vs wrap-tag oracle); failed-unlock exponential backoff; idle auto-lock (default `15 min`, ignoring passive `GET /status`).
  - Encrypted rolling backup (`vault.enc.bak`), never plaintext, never exported.
  - `security/redactor.js` scrubs vault keys, auth headers, token patterns, and ref-counted active decrypted API keys; suffix-only masking (`****...ab12`).
- **Provider Request Security (M4–M4.2.1):**
  - Closed static registry of **9** providers (`groq`, `gemini`, `openai`, `openrouter`, `anthropic`, `openai_compatible`, `anthropic_compatible`, `ollama`, `local_openai_compatible` — no dynamic imports).
  - Official providers use fixed HTTPS origins; custom public endpoints require HTTPS with DNS resolution validation and request-scoped socket pinning (`providers/safe-http.js`, `agent: false`, TLS SNI + `rejectUnauthorized: true`, blocking loopback/LAN/metadata/WHATWG IPv4-mapped IPv6); local providers permit loopback HTTP and gate private LAN behind explicit `allowLan: true` while always blocking metadata and public HTTP.
  - `redirect: "error"`, header-only auth (never query strings), streamed decompressed `256 KiB` response cap, fatal UTF-8 decode, no raw upstream error bodies leaked.
  - Prompt trust boundary separates system instructions from `UNTRUSTED_NARRATIVE_DATA` / `UNTRUSTED_SESSION_HISTORY`. Zero tools or autonomous execution.
- **Story Session Isolation & Integrity (M5–M5.5):**
  - Immutable frozen baseline (`session.json`) separated from mutable `metadata.json`, authoritative `state.json`, and checksummed append-only `turns.jsonl` / `summaries.jsonl`.
  - Generated narrative content and learned character knowledge never overwrite source Narrative Packs or approved character definitions.
  - Proposed state deltas are strictly validated and filtered (`validateAndApplyStateDelta()`); forbidden prototype keys are rejected; malformed prose falls back safely without mutating state.
  - Single-record `replacesTurnId` regeneration commit, `reconstructStateFromHistory()` rollback to exact `S(n-1)`, `historyRevision` + `activeLastTurnId` concurrency guards, mid-flight `archived` rejection, append-only `dependsOnSummaryIds` dependency graph with fail-closed cycle/malformed validation and transitive invalidation, and Phase 2 `409 SUMMARY_SNAPSHOT_STALE` summarization commit checks prevent stale or superseded narrative effects from contaminating active state or prompts.
  - **Streaming Output Boundaries (M6–M6.0.2):** Streaming SSE routes (`POST /api/sessions/:sessionId/{opening,turns}/stream`) run bounded UTF-8 decoders (`256 KiB` cap), never expose credentials or raw transport metadata in events, never rotate or fall back after emitting deltas, abort upstream generation on disconnect, recheck `signal.aborted` inside Phase 2 `withSessionLock()` and again synchronously immediately before `appendTurn()` (zero intervening `await`), stream only decoded `"narration"` text via `textContent` (zero raw JSON), and never persist partial output or unvalidated state deltas.
  - **Portable Export, Backup & Previewer Boundaries (M7–M7.0.1):** Allowlist-only packaging strictly excludes `vault.enc.*`, API keys, master secrets, ciphertext, and `activeCredentialId` references (plus secret token scanning on exported preferences). Preview runs zero writes; `createExport({ scope: 'project' })` and `applyImport()` / `restoreBackup()` hold deterministic ordered pack and session locks together, re-check conflicts and regular-file safety inside held locks, validate full SHA-256 checksums and safe relative paths (symlink-rejected), reconcile every imported session inside its already-held lock (`422 IMPORTED_SESSION_INVALID` if invalid), and roll back overwritten bytes, newly created files, and empty newly created directories on any write or reconciliation error. Response Previewer performs dry-run delta validation strictly on cloned state with zero disk mutation.
- **Authoritative State Ownership (M3/M4):**
  - Server owns `chainId`, `parentIntegrationId`, `revision`, `origin`, `epistemicStatus`, `state`, and `canonSnapshotHash`.
  - Model outputs remain `pending_review` / `unresolved` proposals requiring explicit approval.
  - All imported and generated content renders strictly via `textContent`.
- **Filesystem Security:** `0700` dirs / `0600` files, `O_NOFOLLOW`, `O_EXCL`, `handle.stat().isFile()`, symlink rejection, atomic writes with `strictDirSync` + F4 post-rename verification, startup orphan/temp reconciliation.

## 2. Honest Residual Limitations
- **Same-user OS compromise:** Any process running as the same OS user can inspect live server memory or swap while unlocked.
- **V8 memory zeroization:** `Buffer.fill(0)` clears KEK/DEK/subkey buffers on lock; immutable JS strings and GC copies cannot be guaranteed zeroized immediately.
- **Native `scrypt` non-interruptibility:** Once dispatched to libuv's threadpool, `scrypt` runs to completion before returning.
- **Node.js `openat(dirfd)` gap:** Same-user parent-directory TOCTOU remains a documented limitation.
- **Single-process scope:** Locks, leases, and unlocked vault state apply to one server process per `DATA_DIR`.
- **Upstream billing on abort:** Aborting an in-flight HTTP call prevents commit locally but the provider may still bill already-generated tokens.
- **All M1–M7 milestones implemented locally** (cloud sync, multiplayer, branching timelines, and semantic/vector retrieval remain out of scope / unimplemented).
