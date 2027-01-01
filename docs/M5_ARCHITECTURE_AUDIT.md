# Gargantuan — M5 Read-Only Architecture Audit

**Audit Date:** 2027-01-01  
**Mode:** Read-only forensic audit and architecture mapping (zero code changes, zero commits, zero pushes).  
**Central Question:** *What does Gargantuan still need to become a real interactive narrative engine?*

## 1. Executive Summary

Gargantuan already has strong, tested foundations for **local-first security (M1)**, **lossless plug-and-play Narrative Packs (M2/v3.1)**, **canon-aware character preparation and approval (M3)**, and **multi-provider AI orchestration with an encrypted credential vault (M4/M4.1/M4.2/M4.2.1)**.

However, **Gargantuan currently has zero interactive storytelling runtime**:
- There is no story session entity, no turn pipeline, no `SAY`/`DO`/`EVENT` processing, no persistent story state, no active memory/summarization loop, and no gameplay UI.
- All three core runtime surfaces are explicit placeholders: `PLANNED_API_MILESTONES` (`/api/sessions` → `501 NOT_IMPLEMENTED` in `server/index.js:42`), empty `data/sessions/` directory (`storage/paths.js:132`), and `#gameplay` planned view (`ui/js/app.js:12,19`).
- Beyond the missing session layer, **two concrete architectural gaps** in the existing code directly block M5 even before UI work:
  1. **Provider orchestrator coupling:** `ProviderOrchestrator.generate()` (`providers/orchestrator.js:582`) is hardcoded to Character Integration (`buildIntegrationPrompt()` with `PROMPT_VERSION = 'char_integration_v1'` and `parseStructuredJsonOutput()` expecting `startingPosition`, `narrativeRelationship`, `initialSituation`, `immediateContext`). It cannot yet execute a narrative turn prompt or parse a story turn response.
  2. **Document content blind spot:** `getNarrativeContext()` (`narratives/context-provider.js:41–202`) returns **metadata and section indices only** (`id`, `title`, `role`, `path`, `blockIds`, `lineStart`, `lineEnd`, `sha256`) for attached `documents[]`. It does **not** project raw text slices from `.docs/` sidecars, so multi-document imported worlds are currently visible to AI prompts only as titles and headings — not actual lore prose.

## 2. Verified Repository Baseline

| Item | Verified Value |
|------|----------------|
| Branch | `main` |
| Local HEAD | `c6cfa1ad820e2bfde45be8766a091ea03ad0e1bb` (`fix: harden endpoint DNS validation and Anthropic connectivity checks`) |
| Working tree (pre-audit) | Clean |
| Local remotes | None configured (`git remote -v` empty; clean public syncs use separate temp clone) |
| Public GitHub baseline (`NarakaProject/Gargantuan-The-Story-Teller`, `main`) | `a482ae6e8fa981d27b09f5c0431b5e7166177180` (parent `4d66f788fae1a55d7595d6ed871aa8cd62271f61`) |
| Difference between local and public HEAD | Strictly the 9 local-only `.md` documentation files (`ARCHITECTURE.md`, `M4.1_REPORT.md`, `M4.2.1_REPORT.md`, `M4.2_REPORT.md`, `README.md`, `SECURITY.md`, `implementation_plan.md`, `tasks.md`, `walkthrough.md`) excluded by public export policy; public repo also holds `LICENSE`. |
| Runtime dependencies | `0` (`package.json`: Node `>=22.0.0`, ESM, no `dependencies`/`devDependencies`) |
| Automated test baseline | `108/108` passing as reported in `M4.2.1_REPORT.md` (not re-executed during this read-only audit) |

### Local-Only Documentation Present
`ARCHITECTURE.md`, `SECURITY.md`, `README.md`, `implementation_plan.md`, `tasks.md`, `walkthrough.md`, `M4.1_REPORT.md`, `M4.2_REPORT.md`, `M4.2.1_REPORT.md`. None were modified.

## 3. Actual End-to-End Architecture Map

```mermaid
flowchart TD
    subgraph UI["Presentation (Vanilla HTML/CSS/JS)"]
        Overview["#overview (M1)"]
        Library["#library (M2)"]
        NewSess["#new-session (M3 -> SessionInitDraft)"]
        Gameplay["#gameplay (M5 PLANNED STUB)"]
        History["#history (M7 PLANNED STUB)"]
        AiCfg["#ai-settings (M4-M4.2.1)"]
    end

    subgraph Server["Local Loopback HTTP (server/index.js)"]
        API["REST API (/api/narratives, /api/characters, /api/vault, /api/providers)"]
        SessStub["/api/sessions -> 501 NOT_IMPLEMENTED"]
    end

    subgraph Domain["Domain Layers"]
        Nar["narratives/ (schema v1.1.0, document-parser, context-provider)"]
        Char["characters/ (discovery, identity-resolver, validator, approval-machine, service)"]
        Prov["providers/ (registry 9 adapters, orchestrator, prompt-builder, contract, safe-http)"]
        Vault["vault/ (AES-256-GCM DEK/KEK, scrypt, HMAC manifest)"]
    end

    subgraph Store["Local Filesystem (./data/, 0700/0600)"]
        NarData["narratives/<packId>.json + .docs/"]
        CharData["characters/<packId>.{json,integrations.json,drafts.json}"]
        ProvData["config/providers.json + vault/vault.enc.json"]
        SessDir["sessions/ (EMPTY - UNUSED)"]
        Jsonl["storage/jsonl.js (READY - UNUSED BY RUNTIME)"]
    end

    Library --> API --> Nar --> NarData
    NewSess --> API --> Char --> CharData
    Char -->|"getNarrativeContext() metadata only"| Nar
    Char -->|"two-phase lock + buildGenerationRequest()"| Prov
    AiCfg --> API --> Prov --> ProvData
    Prov --> Vault --> ProvData
    Gameplay -.->|"no runtime link"| SessStub
    History -.->|"no runtime link"| SessDir
```

## 4. Layer-by-Layer Assessment

### A. Narrative Pack Layer (`narratives/`, `storage/narratives-store.js`)
- **What exists:**
  - `narratives/schema.js`: canonical versioned schema `CURRENT_SCHEMA_VERSION = '1.1.0'` (`SUPPORTED_SCHEMA_VERSIONS: 1.0.0, 1.1.0`) covering `metadata`, `world` (`overview`, `setting`, `history[]`, `timeline[]`, `rules[]`, `facts[]`), `locations[]`, `entities[]`, `characters[]`, `style` (`tone`, `genre[]`, `themes[]`, `guidance[]`), `opening` (`scenario`, `startingContext`), `customSections[]`, `extensions`, and `documents[]`.
  - Lossless multi-document sidecar architecture (`MAX_DOCUMENT_BYTES = 2 MiB`, `MAX_PACK_TOTAL_BYTES = 10 MiB`) with `ROLE_AUTHORITY = 'descriptive_only'`, byte-range canonical blocks, section indices, and SHA-256 verification.
  - `narratives/context-provider.js`: `getNarrativeContext()` returns a deep-frozen read-only snapshot tagged `trustBoundary.dataClassification = 'untrusted_narrative_data'`, `executableInstructions = false`, `mayOverrideSystemRules = false`.
  - Sample pack `narratives/sample-pack.js` (`the-lantern-quay`) is completely generic and free of hardcoded user lore.
- **Can it represent rich worlds generically?** Yes — legacy fields plus lossless multi-document TXT/MD imports handle arbitrary settings without core code changes.
- **Key gaps:**
  1. **No raw text / block excerpt retrieval in `getNarrativeContext()`:** Only section metadata (`path`, `blockIds`, `lineStart`, `lineEnd`, `sha256`) is returned — **not** the actual prose from `.docs/` sidecars (`narratives/context-provider.js:126–154`). There is no keyword/section-based chunk selector for fitting large documents inside a prompt budget.
  2. **Source canon vs generated story separation:** Works cleanly *by omission* today (nothing writes generated story content back into `narratives/`), but no formal layer exists yet for storing generated world developments separately from immutable pack canon.

### B. Character Integration Layer (`characters/`, `storage/characters-store.js`)
- **What exists:**
  - `characters/schema.js`: independent character schema (`v1.0.0`) strictly separating `epistemicStatus` (`explicit | inferred | unresolved`) from `origin` (`legacy_pack | document_discovered | user_created | user_manual | user_confirmed | generated`), with `identity`, `profile`, `relationships[]`, `knowledge.{knows[], doesNotKnow[]}`, `temporalStates[]`, `facts[]`, `ambiguities[]`, `conflicts[]`, and `provenance`.
  - `characters/discovery.js` & `characters/identity-resolver.js`: conservative discovery + non-auto-merging identity resolution.
  - `characters/validator.js`: deterministic structured validator checking identity mismatches, duplicate active identities, structured `knows`/`doesNotKnow` conflicts, relationship targets, temporal anchors, and cited provenance refs.
  - `characters/approval-machine.js`: explicit immutable lifecycle (`candidate -> pending_review -> approved | needs_revision | rejected | superseded`).
  - `characters/service.js`: two-phase locking around provider calls, server-owned revision lineage (`chainId`, `parentIntegrationId`, `revision`), canonical `canonSnapshotHash` drift checks, and `createSessionDraft()` producing `SessionInitDraft` (`status: 'draft_awaiting_m5'`, `readinessStatus: 'ready_for_m5'`).
- **Are character integrations actually used by narrative generation?**
  - **No.** They are validated, approved, and stored in `data/characters/<packId>.integrations.json` and `data/characters/<packId>.drafts.json`, ready to serve as a session initialization input, but **nothing executes a story turn or reads those records during gameplay**.
  - Notice `createSessionDraft()` (`characters/service.js:840–860`) stores `approvedIntegrationId` and `approvedIntegrationRevision` (plus `characterId` and `openingAnchor`), **not** a frozen copy of the approved integration output itself. When M5 creates a session, it should snapshot the approved integration output + character baseline into the session directory so later pack/character edits cannot mutate an in-progress story.

### C. Provider and Generation Layer (`providers/`, `vault/`)
- **What exists:**
  - Closed static registry (`providers/registry.js`) with **9** providers (`groq`, `gemini`, `openai`, `openrouter`, `anthropic`, `openai_compatible`, `anthropic_compatible`, `ollama`, `local_openai_compatible`), encrypted vault (`vault/`), multi-key pools, round-robin rotation, cooldowns, DNS-pinned outbound fetch (`providers/safe-http.js`), and bounded streaming response caps (`MAX_RESPONSE_BYTES = 256 KiB` in `providers/contract.js:6`).
  - Provider config (`providers/config-store.js` v1.2.0) persists `modelId`, `temperature`, `maxOutputTokens` (clamped `128..4096`), `baseUrl`, `allowLan`, `selectionMode`.
  - **Only one generation pipeline exists today:**
    `CharactersService.generateIntegration()` → `buildGenerationRequest()` (`characters/generation-port.js:17`) → `ProviderOrchestrator.generate()` (`providers/orchestrator.js:582`) → `buildIntegrationPrompt()` (`providers/prompt-builder.js:36`) → `adapter.generate()` → `parseStructuredJsonOutput()` (`providers/contract.js:128`).
- **Critical bottleneck:** `ProviderOrchestrator.generate()` is **not task-neutral**:
  - It unconditionally calls `buildIntegrationPrompt(request)` (hardcoded `SYSTEM_INSTRUCTION` for character integration).
  - It unconditionally calls `parseStructuredJsonOutput(rawRes.rawText)` (hardcoded required fields `startingPosition`, `narrativeRelationship`, `initialSituation`, `immediateContext`).
  - It unconditionally injects `characterId: request.character.id` into the return payload.
  - `MAX_PROMPT_BYTES = 24 * 1024` (`providers/contract.js:7`) is hardcoded and applies only inside `buildIntegrationPrompt()`.
- **What M5 should reuse (do NOT redesign):** All 9 adapters, credential vault, key pools, rotation/cooldowns, DNS pinning, concurrency permits (`MAX_PER_PROVIDER = 2`, `MAX_GLOBAL = 4`), timeouts (`PER_ATTEMPT_TIMEOUT_MS = 45_000`, `TOTAL_DEADLINE_MS = 75_000`), and `readBoundedUtf8Stream()`.

### D. Session and Story Execution Layer
- **Status: `MISSING`.**
- Evidence:
  - `server/index.js:42`: `{ prefix: '/api/sessions', milestone: 'M5', label: 'Interactive Narrative & Sessions' }` returns `501 NOT_IMPLEMENTED`.
  - `ui/js/app.js:12,19`: `#gameplay` renders `renderPlannedSection('gameplay')`.
  - `characters/service.js:843`: `draft.status = 'draft_awaiting_m5'`.
  - No `sessions/` domain directory, no `storage/sessions-store.js`, no turn schema, no session state schema, no opening-scene generator, and no resume/list/delete session flow exist anywhere in the codebase.

### E. Persistence Layer (`storage/`)
- **Reusable assets already built:**
  - `storage/atomic.js`: atomic write + fsync + `isPostRenameError()` helper (already used everywhere).
  - `storage/paths.js`: `ensureDataLayout()` already creates `data/sessions/` (`0700`), `assertSafeSegment()`, `resolveInside()`, `assertNoSymlinkEscape()`.
  - `storage/pack-lock.js`: `createPackLockCoordinator()` provides clean single-process FIFO async locking pattern (reusable pattern for per-session locking!).
  - **`storage/jsonl.js`: fully implemented and unit-tested, currently unused in production runtime!** Provides `appendJsonl()` (monotonic `seq`, ISO `ts`, truncated SHA-256 `checksum`, `handle.sync()`), `readJsonl()` (corrupt-line skipping & recovery), and `repairJsonl()` (backup + atomic rewrite).
- **Important practical persistence gap:**
  - Pack deletion (`storage/narratives-store.js:726`, wired to `charactersStore.cleanupForDeletedPack`) does **not** know about sessions yet. Sessions must either store a self-contained frozen canon/character baseline snapshot (recommended so deleting a pack does not break past stories) or explicitly warn/archive/unlink on pack deletion.

### F. User Interaction Layer (`ui/`)
- **Active views:** `#overview` (M1), `#library` (M2), `#new-session` (M3 — stops at `SessionInitDraft`), `#ai-settings` (M4–M4.2.1), `#app-settings` (M1).
- **Planned stubs:** `#gameplay` (M5), `#history` (M7).
- **`SAY` / `DO` / `EVENT` semantics:** **Zero implementation** exists in JS, server routes, or prompt builders — only UI placeholder copy in `ui/i18n/en.json:240–243` (`"Say, Do, Event, and natural-language input"`, `"Quiet visual distinction for Narrative, Say, Do, and Event turns"`).

## 5. Main Narrative Bottlenecks (Ranked by Real Storytelling Impact)

1. **No Story Session Engine or Turn Runtime (`P0` blocker):** There is no session lifecycle, turn record, opening scene generator, or execution loop converting player input into a persisted continuation.
2. **Orchestrator Coupled to Character Integration Schema (`P0` blocker):** `ProviderOrchestrator.generate()` hardcodes `buildIntegrationPrompt()` and `parseStructuredJsonOutput()`. M5 needs a minimal task-neutral execution method (e.g., `executeCompletion({ prompt, parseOutput, requestId, signal })`) reusing all existing pool/retry/timeout/security machinery.
3. **No `SAY` / `DO` / `EVENT` Operational Contract (`P0`):** Without distinct input types, prompt framing, and response semantics, Gargantuan collapses into generic chat instead of interactive storytelling.
4. **Attached Document Prose Invisible to Prompts (`P0/P1`):** `getNarrativeContext()` omits block text from `.docs/` sidecars (`narratives/context-provider.js:126–154`). Rich multi-document imported worlds cannot inform actual storytelling until a bounded excerpt/section reader exists.
5. **No Structured Story State or Separate Generated History (`P0`):** Without a compact structured state object (`location`, `presentCharacters`, `timeLabel`, `objectives`, `recentDevelopments`, `characterKnowledgeUpdates`) stored separately from Narrative Pack canon, every turn forces the model to rediscover reality from raw prose.
6. **No Long-Session Memory / Rolling Summarization (`P1`):** `MAX_PROMPT_BYTES = 24 KiB` is easily exceeded after ~15–30 rich turns. Without recent-turn windowing + rolling session summary + persistent key facts, coherence degrades rapidly in long sessions.
7. **No Pack-Edit / Pack-Delete Isolation for Active Stories (`P0`):** `SessionInitDraft` stores references (`approvedIntegrationId`), not frozen snapshots. A session created from a draft should snapshot its starting canon summary, character baseline, and approved integration output so editing or deleting the source pack never breaks an active story.
8. **No Gameplay UI or Resume Flow (`P0`):** Players cannot enter a story from a `SessionInitDraft`, pick `SAY`/`DO`/`EVENT`, read formatted turns, retry failed turns safely without losing input, inspect story state, or resume after restart.

## 6. Key Strengths to Preserve

- **Zero-dependency, clean ESM architecture** — easy for one developer to read and maintain.
- **Lossless M2 storage & provenance** — source bytes in `.docs/` are immutable and hash-verified; generated story events will never touch them.
- **M3 epistemic discipline** — `knows` vs `doesNotKnow`, `explicit` vs `inferred` vs `unresolved`, and `canonSnapshotHash` are already modeled and validated.
- **M4.2.1 provider engine** — 9 providers (including free/local Ollama & LM Studio with vault locked!), key pools, cooldowns, DNS-pinned safe fetch, and bounded streaming are ready to power narrative turns directly.
- **Pre-built `storage/jsonl.js` & `storage/atomic.js`** — exact primitives needed for crash-resilient append-only turn logs + atomic state snapshots.
- **Trust boundary convention** — `SYSTEM_INSTRUCTION` vs `UNTRUSTED_NARRATIVE_DATA` is already established in `providers/prompt-builder.js` and should carry directly into narrative turn prompts.
