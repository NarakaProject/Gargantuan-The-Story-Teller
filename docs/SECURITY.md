# Security Policy & Architecture

## 1. Active Protections (M1–M4)
- **Loopback-only HTTP server** (`127.0.0.1`, `::1`, `localhost`), `Host`/`Origin`/`Sec-Fetch-Site` validation, strict CSP (`connect-src 'self'`, `script-src 'self'`), `nosniff`, `DENY`, `no-referrer`, `CORP: same-origin`, `Cache-Control: no-store` on API JSON.
- **Credential Vault (M4):**
  - Async `crypto.scrypt` (`N=131072`, `r=8`, `p=1`, `maxmem=320 MiB`, strict bounds before KDF execution).
  - Random 256-bit DEK + HKDF-SHA256 subkeys (`recordKey`, `manifestKey`) + AES-256-GCM (`12B` random nonce per encrypt) + immutable record AAD + full-vault `manifestMac` (**F1**).
  - Single-owner `activeCredentialId` in `providers.json` (**F2**); single-flight vault mutex; coalesced `lock()` with in-flight lease draining and session abort (**F6**); generic `401 VAULT_UNLOCK_FAILED` (no secret vs wrap-tag oracle); failed-unlock exponential backoff; idle auto-lock (default `15 min`, ignoring passive `GET /status`).
  - Encrypted rolling backup (`vault.enc.bak`), never plaintext, never exported.
  - `security/redactor.js` scrubs vault keys, auth headers, token patterns, and ref-counted active decrypted API keys; suffix-only masking (`****...ab12`).
- **Provider Request Security (M4):**
  - Closed static registry (`groq`, `gemini` only — no arbitrary URLs or dynamic imports).
  - Fixed official HTTPS endpoints, `redirect: "error"`, header-only auth (`Authorization: Bearer` / `x-goog-api-key`, never query strings).
  - Streamed decompressed `256 KiB` response cap, fatal UTF-8 decode, no raw upstream error bodies leaked.
  - Prompt trust boundary separates system instructions from `UNTRUSTED_NARRATIVE_DATA` (`24 KiB` cap). Zero tools/autonomous execution.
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
- **Not yet implemented:** M5–M7 (interactive gameplay turns, long-session memory, exports/previewer).
