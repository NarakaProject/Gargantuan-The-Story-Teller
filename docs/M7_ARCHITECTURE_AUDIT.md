# Gargantuan — M7 Architecture Audit (Export/Import, Backup/Restore & Response Previewer)

**Baseline:** Local `main` after M6.0.1 cancellation-vs-commit race hotfix  
**Runtime:** Node.js `>=22` ESM, vanilla HTML/CSS/JS, **0 runtime dependencies**.

## 1. Existing Data Layout (`storage/paths.js`, `0700` dirs / `0600` files)
- `data/config/settings.json` — UI language & theme (non-secret).
- `data/config/providers.json` — Provider/model preferences (non-secret; **contains `activeCredentialId` references that MUST be stripped in portable exports/backups**).
- `data/vault/vault.enc.json` & `vault.enc.bak` — **STRICTLY EXCLUDED** from all portable exports and ordinary narrative backups. Existing encrypted vault backup remains separate and user-controlled.
- `data/narratives/<packId>.json` & `<packId>.docs/` — Narrative Packs (`1.1.0`) and lossless UTF-8 raw sidecars.
- `data/characters/<packId>.json`, `.integrations.json`, `.drafts.json` — Characters, immutable revision chains, `SessionInitDraft`.
- `data/sessions/<sessionId>/` — Immutable `session.json`, mutable `metadata.json`, authoritative `state.json`, append-only checksummed `turns.jsonl` and `summaries.jsonl`.

## 2. Existing Infrastructure Reused
- `utils/canonical-json.js` — `canonicalSha256()` for deterministic package/backup integrity checksums.
- `storage/atomic.js` — `writeJsonAtomic()` / `writeFileAtomic()` (`0600`, temp+rename).
- `storage/paths.js` — `assertSafeSegment()`, `resolveInside()`, `assertNoSymlinkEscape()` blocking traversal & symlinks.
- `storage/sessions-store.js` — `loadAndReconcile()` ensures exported/restored sessions honor M5.5/M5.5.1 integrity and summary dependency graphs.
- `storage/narratives-store.js` & `storage/characters-store.js` — shared per-pack lock coordinator so exports/backups read consistent snapshots.
- `sessions/prompt-builder.js`, `sessions/turn-parser.js`, `sessions/schema.js`, `providers/orchestrator.js` — reused verbatim for **M7.2 Response Previewer** (zero duplicate provider/narrative pipeline!).
- `ui/js/app.js` — `#history` navigation route is already reserved for M7.

## 3. Security & Secret-Exclusion Design
- **Explicit allowlist packaging** (never zipping `./data/` blindly): only `narratives/`, `characters/`, `sessions/`, and optional sanitized `preferences` (`settings.json` + credential-free provider preferences stripping `activeCredentialId` and `credentials` metadata).
- **Zero-secret verification scan** on every export & backup payload before returning/saving (blocks any secret key pattern or vault/credential field via `security/redactor.js` conventions + explicit key allowlists).
- **Import / Restore safety:**
  - Always preview before committing (`preview` endpoint performs zero disk mutation).
  - Full SHA-256 package/file checksum verification, schema/version check, path traversal rejection (`..`, `\`, `\0`, leading `/`, unexpected top-level dirs), symlink rejection, and explicit `confirm: true` before mutation.
  - Non-destructive conflict handling: reports existing IDs in preview; refuses silent overwrite unless explicitly confirmed (`replaceExisting: true`).
  - Failed import/restore preserves existing data intact.
- **Response Previewer isolation:** Calls Phase 1 read-only snapshot + `buildNarrativePrompt()` + `orchestrator.executeStructured()` + `parseNarrativeTurnOutput()` + dry-run `validateAndApplyStateDelta()` on a cloned copy of `state`. **Never** appends to `turns.jsonl`, **never** writes `state.json`/`metadata.json`, **never** bumps `historyRevision`, **never** invalidates summaries!
