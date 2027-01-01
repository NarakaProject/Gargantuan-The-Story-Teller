# Gargantuan — The Story Teller

A local-first, narrative-agnostic AI interactive storytelling platform built on **Node.js** with **zero runtime dependencies**.

> **Current Status:** **M1–M6.0.1** (Foundation, Narrative Packs, Character Integration, Encrypted Vault & 9 Providers, Story Sessions, Regeneration Rollback, Summary Dependency Integrity, Native Streaming & Phase 2 Cancel Race Hotfix) and **M7** (Portable Secret-Free Export/Re-Import, Local Backup/Restore & Isolated Response Previewer) are implemented and verified (**154/154** automated tests + live Chrome verification).  
> **Repository:** https://github.com/NarakaProject/Gargantuan-The-Story-Teller  
> Export/Backup/Response Previewer (**M7**) and advanced post-M5 features remain planned / unimplemented.

## Requirements & Startup

- **Node.js:** `>= 22.0.0` (verified on `v26.15.1`), `npm`, **0 runtime dependencies**, no Docker or database server.
- Run locally:
  ```bash
  cp .env.example .env   # optional, non-secret config only
  npm start              # http://127.0.0.1:4310
  npm test               # run all unit, UI, and integration tests
  ```

## Scripts

```bash
npm start                 # Start local loopback server
npm run dev               # Watch mode
npm test                  # Full test suite
npm run test:unit         # Unit tests
npm run test:ui           # UI hygiene & EN/ID parity tests
npm run test:integration  # HTTP, storage, vault, provider & M3/M4 tests
```

## M4 — Credential Vault & AI Provider Engine

Under **AI Settings** (`#ai-settings`), Gargantuan provides local-first encrypted credential management and official REST adapters for **Groq** and **Google Gemini**:

- **Encrypted Credential Vault (`data/vault/vault.enc.json`, `0600`):**
  - Async `crypto.scrypt` (`N=131072, r=8, p=1, maxmem=320 MiB`, `NFKC` normalized master secret ≥ 12 chars, max 1024 B) derives the KEK.
  - Random 256-bit DEK with HKDF-SHA256 subkey separation (`recordKey` for AES-256-GCM records, `manifestKey` for HMAC-SHA256 full-vault `manifestMac`).
  - Immutable identity/crypto fields live in AES-GCM record AAD; mutable display metadata (`label`, `keyMask`, `updatedAt`) is authenticated via `manifestMac` (**F1**).
  - Single coalesced `lock()` aborts active provider requests and waits for in-flight credential leases before zero-filling key buffers (**F6**).
  - Suffix-only masking (`****...ab12`), configurable idle auto-lock (default `15 min`, range `5–60`), failed-unlock backoff, encrypted rolling backup (`vault.enc.bak`).
- **Single Source of Truth for Active Credentials (F2):**
  - Non-secret `data/config/providers.json` (`0600`) is the sole owner of `activeCredentialId` per provider. Deleting an active credential clears it atomically.
- **Official Provider Adapters (Zero SDKs, Zero Custom URLs):**
  - **Groq:** `https://api.groq.com/openai/v1/chat/completions` (`Authorization: Bearer` header, `redirect: "error"`).
  - **Google Gemini:** `https://generativelanguage.googleapis.com/v1beta/models/<id>:generateContent` (`x-goog-api-key` header, never `?key=`, `redirect: "error"`).
  - Streamed decompressed `256 KiB` response cap, `45s` per-attempt / `75s` total deadline, bounded retry (max 2 attempts for transient `429`/`502`/`503`/`504`/network only), bounded concurrency (`2` per provider / `4` global).
- **M3 Integration Hardening:**
  - Two-phase locking releases `withPackLock(packId)` before network calls (**M-03**).
  - Server-owned `chainId`, `parentIntegrationId`, and `revision` (**M-02**).
  - One pending revision per chain; approved parents stay `approved` until a replacement child is explicitly approved atomically (**L-01**).
  - Canonical SHA-256 `canonSnapshotHash` enforced on generation, approval, and `SessionInitDraft` (**M-01**).
  - Stable source-derived composite hash candidate IDs replacing global discovery counters (**F5 / M-04**).

## Sample Pack Policy

On first run only, one small generic sample pack (**The Lantern Quay**) is seeded once and never recreated if deleted.

## Documentation

### Core Architecture & Project Docs
- [ARCHITECTURE.md](./docs/ARCHITECTURE.md) — Full architecture & API reference
- [SECURITY.md](./docs/SECURITY.md) — Security boundaries, vault design & limitations
- [implementation_plan.md](./docs/implementation_plan.md) — Milestone mapping & plan
- [tasks.md](./docs/tasks.md) — Milestone checklist
- [walkthrough.md](./docs/walkthrough.md) — Historical verification results & fixes (M1–M4)

### Milestone Reports
- [M4.1_REPORT.md](./docs/M4.1_REPORT.md) — BYOK completion, batch import & multi-key pools
- [M4.2_REPORT.md](./docs/M4.2_REPORT.md) — Custom Anthropic, local providers & searchable model discovery
- [M4.2.1_REPORT.md](./docs/M4.2.1_REPORT.md) — DNS rebinding protection & Anthropic connectivity semantics
- [M5_REPORT.md](./docs/M5_REPORT.md) — Full M5.0–M5.4 narrative runtime, UI & verification report
- [M5.5_REPORT.md](./docs/M5.5_REPORT.md) — Narrative integrity hotfix, recovery matrix & acceptance audit
- [M5.5.1_REPORT.md](./docs/M5.5.1_REPORT.md) — Summary dependency provenance, transitive invalidation & stale snapshot guards
- [M6_ARCHITECTURE_AUDIT.md](./docs/M6_ARCHITECTURE_AUDIT.md) — M6 read-only provider & streaming audit
- [M6_IMPLEMENTATION_PLAN.md](./docs/M6_IMPLEMENTATION_PLAN.md) — M6 streaming architecture plan
- [M6_REPORT.md](./docs/M6_REPORT.md) — M6 streaming narrative output, provider matrix & verification report
- [M6_0_1_REPORT.md](./docs/M6_0_1_REPORT.md) — M6.0.1 Phase 2 cancellation-vs-commit race hotfix
- [M7_ARCHITECTURE_AUDIT.md](./docs/M7_ARCHITECTURE_AUDIT.md) — M7 storage & security audit
- [M7_IMPLEMENTATION_PLAN.md](./docs/M7_IMPLEMENTATION_PLAN.md) — M7 export/backup/previewer plan
- [M7_REPORT.md](./docs/M7_REPORT.md) — M7 export/re-import, backup/restore & Response Previewer report

### M5 Planning & Read-Only Audit
- [M5_ARCHITECTURE_AUDIT.md](./docs/M5_ARCHITECTURE_AUDIT.md) — End-to-end architecture audit & bottlenecks
- [M5_NARRATIVE_CAPABILITY_MATRIX.md](./docs/M5_NARRATIVE_CAPABILITY_MATRIX.md) — Capability status & priority matrix
- [M5_IMPLEMENTATION_ROADMAP.md](./docs/M5_IMPLEMENTATION_ROADMAP.md) — Proposed M5 sub-milestones & testing strategy
- [M5_DECISIONS_REQUIRED.md](./docs/M5_DECISIONS_REQUIRED.md) — Open product decisions for M5
