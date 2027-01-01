# Gargantuan — Architecture

## 1. Guiding Constraints
- **Runtime:** Node.js `>= 22` ES Modules, **zero runtime dependencies**.
- **Local-First:** Single loopback HTTP process (`127.0.0.1:4310`), portable files under `./data/`.
- **Single-Process Model:** In-memory locks (`storage/pack-lock.js`), `sidecarLeases`, and unlocked vault state assume one Node.js server process per `DATA_DIR`.

## 2. Storage Layout (`0700` dirs / `0600` files)
- `data/config/settings.json` — UI language & theme.
- `data/config/providers.json` — Non-secret provider/model settings; **sole authoritative owner** of `activeCredentialId` per provider (**F2**).
- `data/vault/vault.enc.json` & `vault.enc.bak` — Encrypted credential vault & rolling encrypted backup (never exported).
- `data/narratives/<packId>.json` & `<packId>.docs/` — Narrative Packs (`1.1.0`) and lossless raw sidecars.
- `data/characters/<packId>.{json,integrations.json,drafts.json}` — Characters, immutable revision chains, `SessionInitDraft` (`draft_awaiting_m5`).
- `data/sessions/` — Reserved for M5 (untouched by M1–M4).

## 3. Credential Vault (`vault/envelope.js`, `vault/service.js`)
- **KDF:** Async `crypto.scrypt` (`N=131072`, `r=8`, `p=1`, `keyLength=32`, `maxmem=320 MiB`, `NFKC` normalization, 32-byte random salt, master secret 12 chars–1024 B). Strict pre-execution parameter bounds validate `128*N*r + 128*r*p + 256*r <= 300 MiB`.
- **Key Separation:** Random 256-bit DEK wrapped by KEK (`AES-256-GCM`, DEK wrap AAD binds `kdf.*`). HKDF-SHA256 derives `recordKey` (`gargantuan-vault-v1-records`) and `manifestKey` (`gargantuan-vault-v1-manifest`).
- **F1 Metadata Integrity:** AES-GCM record AAD binds immutable fields (`id`, `providerId`, `purpose`, `algorithm`, `keyVersion`, `createdAt`). `manifestMac` (HMAC-SHA256 with `manifestKey`) binds full envelope structure and mutable metadata (`label`, `keyMask`, `updatedAt`, `orderedRecordIds`, `recordCount`, `nonce`, `tag`). Label edits update `manifestMac` atomically without re-encrypting ciphertext.
- **F4 Atomic Write Outcomes:** `writeJsonAtomic(..., { strictDirSync: true })` distinguishes `before_rename` vs `after_rename`. Post-rename failures re-read disk and verify `manifestMac` (`COMMITTED_DURABILITY_UNCERTAIN`) instead of blindly retrying.
- **F6 Lock & Lease Sync:** `lock()` coalesces concurrent calls via `lockPromise`, sets `state = 'locking'` immediately (rejecting new `withCredential()` with `423`), aborts `sessionAbortController`, waits for active credential leases (≤ 5s), then zero-fills `dek`/`recordKey`/`manifestKey` and clears registered secrets.

## 4. Provider Engine (`providers/`)
- **Closed Registry (`providers/registry.js`):** Hardcoded `groq` and `gemini` adapters only. Zero dynamic module imports, zero custom endpoints.
- **Adapters (`providers/adapters/{groq,gemini}.js`):** Native `fetch`, fixed official HTTPS origins, `redirect: 'error'`, header-only auth (`Authorization: Bearer` / `x-goog-api-key`, never query params), `readBoundedUtf8Stream` (`256 KiB` decompressed cap), strict refusal/truncation/JSON checks, server-side `healthCheck` & live `listModels`.
- **Prompt Builder (`providers/prompt-builder.js`):** Versioned `char_integration_v1`; system rules separated from `UNTRUSTED_NARRATIVE_DATA` JSON (`24 KiB` deterministic context budget). Zero credentials or local paths ever enter prompts.
- **Orchestrator (`providers/orchestrator.js`):** Concurrency semaphore (`2` per provider / `4` global, idempotent release), combined `AbortSignal` (client disconnect + vault lock + shutdown + `45s`/`75s` deadlines), bounded retry (max 2 attempts for transient `429`/`502`/`503`/`504`/network only).

## 5. M3 Integration Hardening (`characters/`)
- **F5 Stable Discovery (`characters/discovery.js`):** Composite source hash IDs (`canonicalSha256([doc.id, sec.id, normName])` / `[doc.id, sectionKey, normName]`) replace global counters. Stale `resolutions[]` referencing deleted/renamed candidates surface as `staleResolutions[]` (`needs_review`).
- **Two-Phase Locking (M-03):** `generateIntegration()` and generated `reviseIntegration()` capture an immutable snapshot in Phase 1, release `withPackLock(packId)`, call the provider, then reacquire the lock in Phase 2 to verify pack, character, lineage, pending sibling, and `canonSnapshotHash`.
- **Canonical Snapshot Hash (M-01):** `computeCanonSnapshotHash()` uses `utils/canonical-json.js` over an explicit manifest including `promptVersion`. Enforced on generation commit, approval, and `createSessionDraft()`.
- **Server-Owned Lineage (M-02):** `generateIntegration()` ignores client `chainId`, `parentIntegrationId`, and `revision`.
- **Deferred Approved-Parent Supersession (L-01):** Approved parents stay `approved` while replacement children are `pending_review` (max 1 pending child per chain). Approving the child supersedes the parent atomically inside the single `.integrations.json` file write.
- **F3 Deletion & Orphan Cleanup:** Pack-first unlink in `NarrativeStore.deletePack()` + idempotent `CharactersStore.cleanupForDeletedPack()` + startup `reconcileOrphans()` (also cleans abandoned `.tmp` files).

## 6. Key M4 API Routes
- `GET /api/vault/status`, `POST /api/vault/{create,unlock,lock,change-master-secret,rotate-dek,restore}`, `PATCH /api/vault/settings`
- `POST /api/vault/credentials`, `PUT /api/vault/credentials/:id`, `DELETE /api/vault/credentials/:id?confirm=true`
- `GET /api/providers`, `PUT /api/providers/active`, `PUT /api/providers/:providerId/{config,active-credential}`, `GET /api/providers/:providerId/models`, `POST /api/providers/:providerId/test`
- `POST /api/characters/:packId/integrations/{generate,:id/revise}` (with HTTP disconnect `AbortController`)
- `GET/POST /api/{sessions,exports}*` → explicit `501 NOT_IMPLEMENTED`
