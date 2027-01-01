# Gargantuan - The Story Teller — Walkthrough

## Commit History
- **M1 — Foundation:** `d79c654c1839ae27ab6facbfe351dd9b911633fa` (`feat: establish Gargantuan M1 foundation`)
- **M2 — Narrative Pack Foundation:** `3c37c83353dd74f8754c99db430a7fdc1b8b4357` (`feat: complete M2 narrative pack foundation`)
- **M2 — Flexible Narrative Import (v3.1):** `9b3605111e438c56d7b02b788a9705efbefeeef8` (`feat: add lossless multi-document narrative import`)
- **M2 — UI Dropdown Correction:** `b52db008aedacca7177c263822d078f4b7f74ff4` (`fix: replace oversized native role select with custom dropdown`)
- **M3 — Character Integration Engine:** `29ed31085253141812170015f398f23b8f721967` (`feat: implement deterministic character integration engine`)
- **M4 — AI Provider Engine & Credential Vault:** Verified below.

---

## M4 AI Provider Engine & Credential Vault

### Six Targeted Findings Resolved
- **F1 — Vault Record AAD & Metadata Consistency:** [vault/envelope.js](vault/envelope.js) binds immutable identity/crypto fields (`id`, `providerId`, `purpose`, `algorithm`, `keyVersion`, `createdAt`) in AES-GCM record AAD and authenticates full vault structure + mutable metadata (`label`, `keyMask`, `updatedAt`, `orderedRecordIds`, `recordCount`, `nonce`, `tag`) via HKDF-derived HMAC-SHA256 `manifestMac`. Label edits succeed without re-encryption; tampering with any field fails verification.
- **F2 — Single Source of Truth for Active Credentials:** [providers/config-store.js](providers/config-store.js) (`data/config/providers.json`) is the sole owner of `activeCredentialId` per provider. The vault never duplicates it and invokes `onCredentialDeleted` on deletion to clear dangling references atomically.
- **F3 — Pack Deletion & Orphan Cleanup:** [storage/characters-store.js](storage/characters-store.js) `reconcileOrphans()` now also cleans abandoned `.tmp` files; repeated cleanup is idempotent and preserves unrelated packs.
- **F4 — Atomic Write Outcome Handling:** [storage/atomic.js](storage/atomic.js) (`isPostRenameError`) + [vault/service.js](vault/service.js) (`persistEnvelopeWithBackup`) + [characters/service.js](characters/service.js) (`persistIntegrationsSafe`) enable `strictDirSync: true`, distinguish `before_rename` vs `after_rename`, and verify disk state (`COMMITTED_DURABILITY_UNCERTAIN`) instead of blindly retrying.
- **F5 — Stable Document-Discovered Candidate Identity:** [characters/discovery.js](characters/discovery.js) uses deterministic `canonicalSha256` source identity hashes (no global counter, no mutable line numbers); [characters/identity-resolver.js](characters/identity-resolver.js) flags deleted/renamed resolution targets in `staleResolutions[]` (`needs_review`).
- **F6 — Vault Lock & Credential Retrieval Race:** [vault/service.js](vault/service.js) implements a coalesced `lockPromise`, immediate `state = 'locking'` gate, `sessionAbortController`, and active `inFlightCredentialOps` lease counter so keys zero-fill only after active leases exit.

### Key M4 Modules Added & Updated
- **New:** `utils/canonical-json.js`, `vault/envelope.js`, `vault/service.js`, `providers/contract.js`, `providers/registry.js`, `providers/config-store.js`, `providers/prompt-builder.js`, `providers/orchestrator.js`, `providers/adapters/groq.js`, `providers/adapters/gemini.js`, `ui/js/views/ai-settings.js`, `tests/unit/vault.test.js`, `tests/unit/providers.test.js`, `tests/integration/m4.test.js`.
- **Updated:** `storage/paths.js`, `storage/atomic.js`, `storage/characters-store.js`, `security/redactor.js`, `characters/discovery.js`, `characters/identity-resolver.js`, `characters/service.js`, `server/config.js` (`0.4.0`, `M4`), `server/router.js` (`PUT`), `server/index.js`, `ui/js/api.js`, `ui/js/app.js`, `ui/js/views/new-session.js`, `ui/i18n/{en,id}.json`, `tests/unit/redactor.test.js`, `tests/integration/{server,characters}.test.js`.

### Bugs Caught & Fixed During M4 Testing
1. `server/router.js`: Missing `router.put(...)` helper caused `TypeError: router.put is not a function` on `/api/providers/*` and `/api/vault/credentials/:id` routes. Added `put`.
2. `tests/unit/vault.test.js`: Second `VaultService` instance omitted `onCredentialDeleted` hook in delete assertion. Wired hook properly.

### Verification Results
- **Automated Tests — `80/80` PASS (`0` fail, `0` skipped, `0` runtime deps):**
  - `npm run test:unit`: **55/55 passed** (includes real default `N=131072` async `scrypt` verified at **`440 ms`** on this Mac!)
  - `npm run test:ui`: **3/3 passed** (100% EN/ID parity, CSP hygiene, favicon/hamburger guards)
  - `npm run test:integration`: **22/22 passed** (`M1` + `M2` + `M3` + `M4` suites covering F1–F6, M-01–M-05, L-01, L-06, mocked Groq/Gemini, two-phase lock, stale snapshots, restart persistence, and secret-free logs/responses)
- **Live Chrome Verification (`http://127.0.0.1:4319`, isolated `/tmp/gargantuan-m4-verify`) — `5/5` PASS:**
  - Overview (`M4 · Providers & Vault`, `version: 0.4.0`, `AI Settings M4` active).
  - `#ai-settings` vault create (`Uninitialized → Unlocked`), add fake Groq key (`****...9988` suffix-only mask), `Set Active` (`Ready`), switch Groq ↔ Gemini + model chips + `Save Config` (persisted across reload), `Lock Vault` (`Locked`, `Not Ready` / `vault_locked`), re-unlock (`Ready`).
  - `#new-session` ready notice + `Generate with AI` enabled + manual integration creation (`pending_review · user_manual`).
  - EN/ID switching + Dark theme (`Bahasa Indonesia` / `Gelap`), mobile `390×844` zero horizontal overflow.
  - **Console & Network:** `0` console errors/warnings/CSP violations, `88/88` HTTP requests returned `200`/`201`, `0` external API calls, zero exposure of the fake key in UI/console/inspected responses.
- **Unverified:** Live outbound connectivity to real Groq/Gemini endpoints (not executed — no real user API keys provided; all adapter HTTP contracts tested via deterministic mocked `fetch`).

### Known Limitations
- Same-user OS compromise, V8 immutable JS string copies, native `scrypt` non-interruptibility, Node.js `openat(dirfd)` TOCTOU, single-process lock/vault scope, upstream billing on aborted calls.
- Custom OpenAI-compatible arbitrary endpoints and automatic multi-key pool rotation are intentionally deferred.
- Minor UI polish items observed in Chrome (vertical alignment of `Lock Vault` / `Save Auto-Lock` row, `Muat Ulang` button wrap in ID, verbose Chromium password-not-in-form DOM hint, code-style status tags in ID view).
