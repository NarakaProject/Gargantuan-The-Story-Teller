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
- `data/sessions/<sessionId>/` — M5 persistent story sessions: immutable `session.json` frozen baseline, mutable `metadata.json`, authoritative `state.json`, checksummed append-only `turns.jsonl` & `summaries.jsonl` (`storage/jsonl.js`).

## 3. Credential Vault (`vault/envelope.js`, `vault/service.js`)
- **KDF:** Async `crypto.scrypt` (`N=131072`, `r=8`, `p=1`, `keyLength=32`, `maxmem=320 MiB`, `NFKC` normalization, 32-byte random salt, master secret 12 chars–1024 B). Strict pre-execution parameter bounds validate `128*N*r + 128*r*p + 256*r <= 300 MiB`.
- **Key Separation:** Random 256-bit DEK wrapped by KEK (`AES-256-GCM`, DEK wrap AAD binds `kdf.*`). HKDF-SHA256 derives `recordKey` (`gargantuan-vault-v1-records`) and `manifestKey` (`gargantuan-vault-v1-manifest`).
- **F1 Metadata Integrity:** AES-GCM record AAD binds immutable fields (`id`, `providerId`, `purpose`, `algorithm`, `keyVersion`, `createdAt`). `manifestMac` (HMAC-SHA256 with `manifestKey`) binds full envelope structure and mutable metadata (`label`, `keyMask`, `updatedAt`, `orderedRecordIds`, `recordCount`, `nonce`, `tag`). Label edits update `manifestMac` atomically without re-encrypting ciphertext.
- **F4 Atomic Write Outcomes:** `writeJsonAtomic(..., { strictDirSync: true })` distinguishes `before_rename` vs `after_rename`. Post-rename failures re-read disk and verify `manifestMac` (`COMMITTED_DURABILITY_UNCERTAIN`) instead of blindly retrying.
- **F6 Lock & Lease Sync:** `lock()` coalesces concurrent calls via `lockPromise`, sets `state = 'locking'` immediately (rejecting new `withCredential()` with `423`), aborts `sessionAbortController`, waits for active credential leases (≤ 5s), then zero-fills `dek`/`recordKey`/`manifestKey` and clears registered secrets.

## 4. Provider Engine (`providers/`)
- **Closed Registry (`providers/registry.js`):** **9** static providers across Official (`groq`, `gemini`, `openai`, `openrouter`, `anthropic`), Custom HTTPS (`openai_compatible`, `anthropic_compatible`), and Local (`ollama`, `local_openai_compatible`, `apiKeyOptional: true`). Zero dynamic module imports.
- **Outbound Network Safety (`providers/endpoint-validator.js`, `providers/safe-http.js`):** Strict HTTPS public-only policy for custom endpoints; loopback HTTP always allowed and RFC1918/ULA/`.local` opt-in (`allowLan`) for local providers; metadata/link-local/unspecified/multicast/public-HTTP always blocked; request-scoped DNS validation + socket-pinned `lookup` (`agent: false`, TLS SNI + `rejectUnauthorized: true`, `redirect: 'error'`).
- **Task-Neutral Execution (`providers/orchestrator.js`, `providers/stream-parsers.js`):** `executeStructured()` powers M3 character integration, M5 openings, `SAY`/`DO`/`EVENT`/`FREEFORM` turns, and continuity summarization through the same concurrency semaphore (`2` per provider / `4` global), credential pool rotation, cooldowns, optional-key local execution, combined `AbortSignal`, and `45s`/`75s` deadlines. `executeStructuredStream()` adds normalized native streaming (`start`/`text_delta`/`usage`/`warning`/`complete`/`error`) across all **9** providers (OpenAI-compatible SSE, Anthropic Messages SSE, Gemini SSE, Ollama NDJSON) with explicit pre-delta-only rotation and explicit `fallback_non_streaming` fallback when an adapter lacks `generateStream()`.
- **Prompt Builders:** `providers/prompt-builder.js` (`char_integration_v1`, `24 KiB` budget) and `sessions/prompt-builder.js` (`narrative_turn_v1`, configurable `48 KiB` default budget separating canon, approved character knowledge, frozen/live excerpts, authoritative state, summaries, recent turns, and latest input).

## 5. Story Session Runtime (`sessions/`, `storage/sessions-store.js`)
- **M5.0 Document Excerpts (`narratives/context-provider.js`):** `getDocumentExcerpts()` reads verified raw `.docs/` sidecar slices under read leases with deterministic keyword/section scoring, UTF-8-safe truncation, provenance, and `excerptSha256`.
- **M5.1–M5.5.1 Lifecycle, Integrity & Continuity:** Immutable `session.json` frozen baseline keeps active stories reproducible even if source packs are edited/deleted. Two-phase per-session locking guards turn generation, regeneration, and summarization; `idempotencyKey` prevents duplicate turns and regenerations; `historyRevision` + `activeLastTurnId` + `expectedLastSeq` prevent race overwrites and stale mid-flight commits; `validateAndApplyStateDelta()` enforces server-owned state; `reconstructStateFromHistory()` deterministically replays baseline + active turns + logged `state_correction` records so `regenerateLastTurn()` computes `S'(n) = apply(S(n-1), delta(T'(n)))` cleanly; replacement turns commit atomically via `replacesTurnId` before `turn_superseded` and `summary_invalidated` markers; summaries persist explicit `provenance.dependsOnSummaryIds` and `snapshotDigest`; `filterValidSummaries()` enforces fail-closed cycle/malformed/unknown-ID checks and fixed-point transitive invalidation across arbitrary depth; `summarize()` revalidates the captured history and summary-validity snapshot before append (`409 SUMMARY_SNAPSHOT_STALE`); `parseNarrativeTurnOutput()` provides safe prose-only fallback (D3).
- **Session API:** `GET/POST /api/sessions`, `GET/PATCH/DELETE /api/sessions/:sessionId`, `POST /api/sessions/:sessionId/{opening,opening/stream,turns,turns/stream,turns/regenerate,summarize,preview}`.
- **M6.0.1 Commit Linearization:** Both opening and turn pipelines recheck `signal.aborted` inside `withSessionLock()` before any load/append/write; cancellation wins before durable append begins, and once append starts commit completes consistently.
- **M7 Export/Backup & Response Previewer (`exports/service.js`, `exports/backup-service.js`, `sessions/service.js`, `ui/js/views/history.js`):**
  - `POST /api/exports/{create,preview,import}` — secret-free allowlist JSON bundle (`gargantuan-export` v`1.0.0`) with base64 lossless `.docs/` sidecars, per-entry + full-package SHA-256 checksums, path-traversal/symlink guards, conflict preview, rollback on failed write, and M5.5/M5.5.1 reconciliation.
  - `GET/POST /api/backups`, `GET /api/backups/:backupId/preview`, `POST /api/backups/:backupId/restore`, `DELETE /api/backups/:backupId?confirm=true` — local secret-free snapshots under `<dataDir>/backups/` (`0700`/`0600`), strictly excluding `vault.enc.*`.
  - `POST /api/sessions/:sessionId/preview` — read-only dry-run reusing exact prompt builder, provider engine, parser, and `validateAndApplyStateDelta()` on a cloned state copy with zero mutation.
- **M6 Streaming Pipeline (`sessions/stream-extractor.js`, `sessions/service.js`, `server/index.js`):** Shared `_runOpeningPipeline()` and `_runTurnPipeline()` back both non-streaming and SSE routes (`generation_started`, `text_delta`, `generation_warning`, `generation_completed`, `generation_failed`, `generation_cancelled`). Deterministic incremental JSON scanner streams only decoded top-level `"narration"` characters without ever exposing raw JSON or unvalidated state deltas; authoritative persistence runs only after full output validation and Phase 2 checks succeed.

## 6. M3 Integration Hardening (`characters/`)
- **F5 Stable Discovery (`characters/discovery.js`):** Composite source hash IDs (`canonicalSha256([doc.id, sec.id, normName])` / `[doc.id, sectionKey, normName]`) replace global counters. Stale `resolutions[]` referencing deleted/renamed candidates surface as `staleResolutions[]` (`needs_review`).
- **Two-Phase Locking (M-03):** `generateIntegration()` and generated `reviseIntegration()` capture an immutable snapshot in Phase 1, release `withPackLock(packId)`, call the provider, then reacquire the lock in Phase 2 to verify pack, character, lineage, pending sibling, and `canonSnapshotHash`.
- **Canonical Snapshot Hash (M-01):** `computeCanonSnapshotHash()` uses `utils/canonical-json.js` over an explicit manifest including `promptVersion`. Enforced on generation commit, approval, and `createSessionDraft()`.
- **Server-Owned Lineage (M-02):** `generateIntegration()` ignores client `chainId`, `parentIntegrationId`, and `revision`.
- **Deferred Approved-Parent Supersession (L-01):** Approved parents stay `approved` while replacement children are `pending_review` (max 1 pending child per chain). Approving the child supersedes the parent atomically inside the single `.integrations.json` file write.
- **F3 Deletion & Orphan Cleanup:** Pack-first unlink in `NarrativeStore.deletePack()` + idempotent `CharactersStore.cleanupForDeletedPack()` + startup `reconcileOrphans()` (also cleans abandoned `.tmp` files).

## 7. Key M4 API Routes
- `GET /api/vault/status`, `POST /api/vault/{create,unlock,lock,change-master-secret,rotate-dek,restore}`, `PATCH /api/vault/settings`
- `POST /api/vault/credentials`, `PUT /api/vault/credentials/:id`, `DELETE /api/vault/credentials/:id?confirm=true`
- `GET /api/providers`, `PUT /api/providers/active`, `PUT /api/providers/:providerId/{config,active-credential}`, `GET /api/providers/:providerId/models`, `POST /api/providers/:providerId/test`
- `POST /api/characters/:packId/integrations/{generate,:id/revise}` (with HTTP disconnect `AbortController`)
- `GET/POST /api/exports*` → explicit `501 NOT_IMPLEMENTED` (M7)
