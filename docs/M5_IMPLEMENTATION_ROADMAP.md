# Gargantuan — M5 Implementation Roadmap

**Goal:** Turn Gargantuan from a pack/character/provider workbench into a **working, local-first, persistent interactive narrative engine** that starts stories from any Narrative Pack + approved character, executes distinct `SAY` / `DO` / `EVENT` turns through the existing 9-provider engine, tracks minimal structured story state separately from immutable canon, and resumes cleanly across restarts and multiple independent sessions.

**Guiding Rule:** Reuse M1–M4.2.1 systems directly. Do **not** redesign the vault, credential pools, adapters, Narrative Pack schema, or Character Integration approval machine. Keep M5 proportional — no microservices, no vector database, no full RPG mechanics engine, and zero new runtime dependencies.

## 1. Dependency Order

```mermaid
flowchart LR
    M5_0["M5.0 Provider Generalization\n& Doc Excerpt Reader (P0)"] --> M5_1["M5.1 Session Store &\nLifecycle Engine (P0)"]
    M5_1 --> M5_2["M5.2 Narrative Turn Pipeline\n& SAY/DO/EVENT (P0)"]
    M5_2 --> M5_3["M5.3 Reading-First Gameplay UI\n& Session Resume (P0)"]
    M5_2 --> M5_4["M5.4 Continuity, Memory Summary\n& Knowledge Updates (P1)"]
    M5_3 --> M5_4
```

*(Optional M6+ capabilities — full Export/Backup/Response Previewer [M7], advanced RPG inventory/stats, semantic/embedding retrieval, branching timelines, streaming output — are explicitly deferred.)*

---

## 2. Sub-Milestones

### M5.0 — Task-Neutral Provider Call & Bounded Document Context Reader (`P0`)
- **Objective:** Remove the two small coupling gaps in existing M2/M4 code so M5 can execute narrative prompts and actually *read* imported multi-document lore prose.
- **User-facing capability delivered:** Enabling prerequisite (stories can cite real paragraphs from imported `.txt`/`.md` Narrative Pack documents and run through any of the 9 providers).
- **Existing modules involved:**
  - `providers/orchestrator.js` (add a task-neutral `executeStructured({ requestId, prompt, parseOutput, temperature, maxOutputTokens, signal })` reusing the exact existing pool/rotation/cooldown/timeout/permit/optional-key code; keep `generate()` calling it for M3 backward compatibility!).
  - `narratives/context-provider.js` (add an additive opt-in helper `getDocumentExcerpts(narrativeStore, packId, { query, sectionIds, maxBytes })` reading verified raw sidecar byte ranges via existing reader leases — leaving `getNarrativeContext()` return shape 100% unchanged for M2/M3!).
- **New modules:** None required (keep changes surgical inside existing modules).
- **Dependencies:** Existing M2 v3.1 sidecar reader leases and M4.2.1 `ProviderOrchestrator`.
- **Expected contracts:**
  - `executeStructured()` accepts `{ requestId, prompt: { system, user, promptVersion, contextManifestHash, warnings }, parseOutput: (rawText) => ({ output, warnings }), temperature?, maxOutputTokens?, signal? }`.
  - `getDocumentExcerpts()` returns `[{ documentId, documentTitle, role, roleAuthority: 'descriptive_only', sectionPath, lineStart, lineEnd, text, truncated }]` strictly capped by `maxBytes` and safe UTF-8 decoding.
- **Required tests:**
  - `executeStructured()` works with mocked official, custom, and vault-locked local Ollama adapters + rotates on `429` without breaking M3 `generate()`.
  - `getDocumentExcerpts()` reads real sidecar text via lease, enforces `maxBytes`, never returns unverified hash mismatches, and handles empty/missing `.docs/` cleanly.
- **Acceptance criteria:** M3 integration tests remain 100% green; narrative turns can send custom prompts and retrieve actual imported lore excerpts deterministically.
- **Non-goals:** No new providers, no vault changes, no embeddings/vector DB, no change to `getNarrativeContext()` legacy output, no streaming.

---

### M5.1 — Story Session Store & Lifecycle Engine (`P0`)
- **Objective:** Create a real, crash-safe, multi-session story abstraction stored inside the already-created `data/sessions/` directory using existing `storage/atomic.js` and `storage/jsonl.js`.
- **User-facing capability delivered:** Players can create a story session from a `SessionInitDraft` (or directly from an active pack + approved character / confirmed legacy baseline), list multiple independent sessions, inspect session state, pause/stop, resume after restart, and delete a session with explicit confirmation.
- **Existing modules involved:**
  - `storage/atomic.js`, `storage/jsonl.js` *(first production runtime consumer!)*, `storage/paths.js` (`layout.sessions`), `storage/pack-lock.js` (reuse pattern for per-session FIFO lock), `server/index.js` (replace `/api/sessions` `501` stub with real routes).
  - `characters/service.js` (read-only lookup of approved integration / draft baseline when initializing a session — no changes to approval machine!).
- **New modules:**
  - `storage/sessions-store.js`: manages `data/sessions/<sessionId>/` containing:
    - `session.json` — immutable metadata + frozen baseline snapshot (`packId`, `packVersion`, `canonSnapshotHash`, `frozenWorld`, `frozenCharacter`, `frozenIntegration`, `language`, `createdAt`, `status: 'active' | 'paused' | 'archived'`).
    - `state.json` — mutable authoritative story state (`schemaVersion`, `turnCount`, `lastSeq`, `currentLocation`, `presentCharacters[]`, `storyTimeLabel`, `playerCondition`, `activeObjectives[]`, `worldDevelopments[]`, `characterKnowledgeDelta`, `summaryRef`, `updatedAt`).
    - `turns.jsonl` — append-only checksummed turn log via `storage/jsonl.js` (`seq`, `turnId`, `idempotencyKey`, `inputMode: 'opening' | 'say' | 'do' | 'event' | 'freeform'`, `playerInput`, `narration`, `dialogue[]`, `stateDeltaApplied`, `providerMeta`, `ts`, `checksum`).
  - `sessions/schema.js`: validation, initial state builder, and state-delta validator (server-owned authoritative state — model proposals can **never** directly overwrite canon or arbitrary fields!).
  - `sessions/service.js`: session CRUD, draft-to-session creation, startup JSONL recovery check, per-session locking.
- **Dependencies:** M5.0 (for opening scene later in M5.2, though session creation works independently before generation!).
- **Expected API routes:**
  - `GET /api/sessions` — list all sessions (isolated from corrupt session dirs).
  - `POST /api/sessions` — create session from `draftId` or `{ packId, characterId, approvedIntegrationId?, confirmLegacyBaseline?, language?, openingAnchor? }`.
  - `GET /api/sessions/:sessionId` — session metadata + current `state` + paginated turns (`offset`, `limit`).
  - `PATCH /api/sessions/:sessionId` — update title, `status` (`active | paused | archived`), or manual state edits.
  - `DELETE /api/sessions/:sessionId?confirm=true` — delete session safely (never touches source Narrative Pack or character files!).
- **Required tests:**
  - Create session from `SessionInitDraft`, verify frozen baseline survives later pack edit/deletion.
  - Restart persistence across fresh `createAppServer()` instance.
  - Two independent sessions never leak state or turns into each other.
  - Truncated trailing line in `turns.jsonl` recovers cleanly without losing earlier valid turns.
  - Symlink / path-traversal protection on `sessionId`.
- **Acceptance criteria:** Multiple isolated sessions persist cleanly in `data/sessions/`, recover cleanly on restart, and keep source Narrative Packs untouched.
- **Non-goals:** No M7 portable export/import/backup UI, no turn generation yet, no branching session trees.

---

### M5.2 — Narrative Turn Pipeline, Context Assembler & `SAY` / `DO` / `EVENT` Semantics (`P0`)
- **Objective:** Build the actual interactive storytelling engine turning player inputs into coherent, grounded narrative continuations with distinct operational semantics for `SAY`, `DO`, and `EVENT`.
- **User-facing capability delivered:** Starting a session generates a grounded opening scene; each player turn (`SAY`, `DO`, `EVENT`, or optional `freeform`) produces structured narration + character dialogue + validated incremental state updates without rewriting source canon or hijacking player agency.
- **New modules:**
  - `sessions/prompt-builder.js`: constructs provider-neutral narrative prompts with strict trust separation (`SYSTEM_INSTRUCTION` vs `UNTRUSTED_NARRATIVE_DATA` + `UNTRUSTED_SESSION_HISTORY`) and deterministic byte-budget allocation across:
    1. **Layer 1 — Authoritative canon & style:** pack overview, rules, facts, style guidance, + bounded `getDocumentExcerpts()` matched by active location/characters/recent input.
    2. **Layer 2 — Character baseline & knowledge boundaries:** player character profile + present NPC profiles, explicitly separating `knows` vs `doesNotKnow` (so NPCs do not speak about secrets they have never learned).
    3. **Layer 3 — Current story state & summary:** `state.json` + rolling summary (populated by M5.4; empty placeholder in M5.2).
    4. **Layer 4 — Recent turns window:** last *N* turns from `turns.jsonl` fitted inside the budget.
    5. **Layer 5 — Current player input + mode directive:** explicit `SAY` / `DO` / `EVENT` / `freeform` semantics (below).
  - `sessions/turn-parser.js`: strict parser + sanitizer for structured turn output (`narration`, `dialogue[]`, `proposedStateDelta`, `suggestedFollowUps?`), stripping/rejecting forbidden keys and validating every proposed state field (e.g., `location`, `presentCharacters`, `timeLabel`, `objectives`, `worldDevelopments`, `characterKnowledgeDelta`) before commit!
  - Turn execution method on `sessions/service.js`: **two-phase lock** (mirroring M4 M-03!):
    - Phase 1 (session lock): check `idempotencyKey` (prevent duplicate turns on retry/double-click!), verify `expectedLastSeq`, snapshot state + context, build prompt, release lock.
    - Network call (no lock): `providerOrchestrator.executeStructured(...)` + `parseTurnOutput(...)`.
    - Phase 2 (session lock): re-verify `lastSeq` hasn't advanced, append turn to `turns.jsonl`, atomically commit validated `state.json` (on failure, preserve player input in client and never leave half-committed state!).
- **Distinct `SAY` / `DO` / `EVENT` Operational Semantics:**
  - **`SAY` (dialogue):** Player speaks verbally. Prompt instructs the model to treat input as quoted/spoken words, respond primarily through present characters' reactions, dialogue differentiation, and tone consistent with their `knows`/`doesNotKnow` limits — **without** advancing physical location or resolving major actions unasked.
  - **`DO` (action):** Player attempts a physical or situational action. Prompt instructs the model to resolve the attempt plausibly against world rules, current location, and environment, narrate concrete consequences, and propose corresponding `stateDelta` (location change, object/world development, objective progress) — **without** speaking on the player's behalf or controlling future choices.
  - **`EVENT` (external occurrence):** Environmental shift, arrival, interruption, or unexpected development. Prompt treats input as a world/scene event rather than a player speech or bodily action; updates scene atmosphere, present characters, or `worldDevelopments` accordingly while keeping player agency open.
  - **`freeform` (natural language, optional toggle):** Lets users write natural mixed prose when they don't want to pick a mode; model interprets intent conservatively while preserving player agency.
- **Dependencies:** M5.0, M5.1.
- **Expected API routes:**
  - `POST /api/sessions/:sessionId/opening` — generate opening scene (once, idempotent).
  - `POST /api/sessions/:sessionId/turns` — execute turn `{ mode: 'say' | 'do' | 'event' | 'freeform', input, idempotencyKey, expectedLastSeq }` (supports `AbortSignal`).
- **Required tests (deterministic mocked provider, zero real API keys):**
  - Opening scene initializes from pack + approved character integration.
  - Distinct prompt directives and output handling for `SAY`, `DO`, `EVENT`, and `freeform`.
  - Knowledge boundary prompt inclusion (`doesNotKnow` explicitly surfaced to model).
  - Validated `proposedStateDelta` updates `state.json`; malformed/forbidden/canon-overriding delta fields are rejected/ignored safely.
  - Idempotency key returns existing turn instead of duplicating on retry.
  - Concurrent turn with stale `expectedLastSeq` returns `409`.
  - Generation failure leaves `turns.jsonl` and `state.json` untouched so player input can be retried cleanly.
  - Source Narrative Pack remains byte-for-byte unchanged after multiple turns.
- **Acceptance criteria:** End-to-end opening + multi-turn `SAY`/`DO`/`EVENT` loop works via HTTP API with any configured provider (or mock) and preserves strict canon vs story-history separation.
- **Non-goals:** No streaming tokens yet, no automatic retry loops inside the client that hide errors, no NPC autonomy loops without player turns, no M5.4 summarization yet.

---

### M5.3 — Reading-First Gameplay UI & Session Resume (`P0`)
- **Objective:** Replace the `#gameplay` planned stub (`ui/js/app.js:12,19`) with a calm, legible, long-session storytelling canvas matching Gargantuan's Warm Paper / Deep Ink design language and full EN/ID localization.
- **User-facing capability delivered:** Complete playable experience in the browser:
  - Start session directly from `#new-session` (`SessionInitDraft` → **Start Story** button) or pick/resume any saved session in `#gameplay`.
  - Reading-first chronological feed visually distinguishing **Narrative**, **Say**, **Do**, and **Event** turns quietly (left border/tag/typography, zero noisy chat bubbles).
  - Composer with clear `Say` / `Do` / `Event` (and `Freeform`) mode selector, short hint describing what each mode means, keyboard submit shortcut, and Cancel button during generation.
  - **Input preservation on failure:** failed requests keep the player's text in the composer with an explicit **Retry** action reusing the `idempotencyKey`.
  - Collapsible side/bottom **Story State drawer**: current location, present characters, story time, active objectives, recent world developments, and session metadata (pack + character baseline).
  - Session switcher / pause / delete (with confirmation), desktop `1280×800` & mobile `390×844` responsive layout, light/dark modes, 100% EN/ID parity, strictly `textContent` rendering (no unsanitized HTML!).
- **Existing modules involved:** `ui/js/app.js`, `ui/js/api.js`, `ui/js/views/new-session.js` (add single "Start Story" handoff button on drafts), `ui/styles/components.css`, `ui/i18n/en.json`, `ui/i18n/id.json`.
- **New modules:** `ui/js/views/gameplay.js`.
- **Dependencies:** M5.1, M5.2.
- **Required tests:**
  - `tests/ui/i18n.test.js` EN/ID parity + strict CSP check.
  - Live Chrome browser scenarios (desktop & mobile, EN/ID, light/dark) with deterministic mock provider: start from draft → generate opening → send `SAY`, `DO`, `EVENT` → inspect state drawer → simulate error & verify preserved input + retry → reload page & verify resume → confirm 0 console/JS/CSP errors.
- **Acceptance criteria:** A user can start, play, pause, restart the server, and resume multiple independent stories entirely from the browser UI.
- **Non-goals:** No M7 Response Previewer/export UI (`#history` stays clearly marked planned for M7), no rich-text/HTML rendering of model output, no sound/animations bloat.

---

### M5.4 — Rolling Continuity Summary, Memory Separation & Runtime Knowledge Updates (`P1`)
- **Objective:** Keep stories coherent well beyond the model's context window by separating immediate turns, rolling summaries, persistent world developments, and character-specific learned knowledge.
- **User-facing capability delivered:** Long sessions (25–100+ turns) stay grounded without blowing the prompt budget; characters can legitimately learn new facts during play without erasing their initial `doesNotKnow` provenance.
- **Existing modules involved:** `sessions/service.js`, `sessions/prompt-builder.js`, `storage/sessions-store.js`, `ui/js/views/gameplay.js` (show collapsible summary + learned facts inside drawer).
- **New modules:** `sessions/summarizer.js` (builds deterministic summarization prompt + parses `{ rollingSummary, persistentFacts[], resolvedThreads[], openThreads[] }`, storing versioned snapshots inside `data/sessions/<sessionId>/summaries.jsonl` — never overwriting `turns.jsonl`!).
- **Trigger strategy:** Configurable turn-interval threshold (e.g., summarize older unsummarized turns once unsummarized history exceeds budget or every *N* turns, defaulting to explicit manual **Refresh Summary** button + opt-in automatic threshold — see `M5_DECISIONS_REQUIRED.md`).
- **Character knowledge updates:** Incremental `characterKnowledgeDelta` entries (`{ characterId, statement, learnedAtSeq, source: 'session_event' }`) live strictly inside `state.json` and never mutate `data/characters/` or `data/narratives/`.
- **Optional quality control (proportional):** Lightweight **Regenerate Last Turn** (marks prior turn `superseded` in log or appends replacement, never silently destroying audit history) and explicit player-edit for state drawer facts when the model misunderstands a scene detail.
- **Dependencies:** M5.2, M5.3.
- **Required tests:**
  - Long-session mock test (e.g., 40 turns): prompt stays strictly within configured byte budget, older turns fold into `summaries.jsonl`, recent turns stay verbatim, persistent facts & learned character knowledge stay present.
  - Character knowledge delta persists across restart without modifying source Narrative Pack or character records.
  - Failed summarization does not block playing the next turn or corrupt `state.json`.
- **Acceptance criteria:** Multi-dozen-turn stories stay inside byte budget while retaining key plot events, open threads, and learned character facts.
- **Non-goals:** No embedding/vector store, no graph database, no automated contradiction solver LLM pass on every turn.

---

## 3. Deferred Capabilities (`P2` — Post-M5)

| Capability | Target Milestone | Reason to Defer |
|------------|-----------------|-----------------|
| Full Response Previewer, Export/Re-Import & Backup Recovery (`#history`) | M7 | Explicitly mapped to M7 in `ui/js/app.js` & `server/index.js:43`. |
| Streaming narrative output (SSE / chunked tokens) | Post-M5 / M6 | Adds adapter/UI complexity across all 9 providers; non-streaming already works reliably. |
| Rich RPG mechanics (numeric stats, combat math, full inventory grid, dice) | Optional pack extension / later | Not all narratives are RPGs; minimal `playerCondition` / `worldDevelopments` suffices for M5. |
| Semantic/embedding RAG over huge multi-MB documents | M6+ (only if excerpt matching proves insufficient) | Zero-dependency goal; section/keyword excerpt retrieval handles typical packs cleanly first. |
| Branching story forks / rewind trees | M7+ | Linear append-only `turns.jsonl` is much simpler and safer to ship and verify first. |
| Autonomous multi-NPC background simulation | Out of scope | Conflicts with proportional engineering and player-centered pacing. |

## 4. Testing Strategy for M5

All automated tests run **without real API keys** using deterministic mock providers (extending `tests/helpers/mock-generation-adapter.js` or a small narrative turn mock):
1. **Unit tests:** `sessions/schema.js` validation, state-delta filtering, `sessions/prompt-builder.js` budget allocation & trust-boundary wrapping, `sessions/turn-parser.js` malformed/injection handling, `getDocumentExcerpts()` byte-cap & hash verification, `sessions/summarizer.js` parsing.
2. **Integration tests (full narrative scenarios):**
   - Initialize session from `SessionInitDraft` → generate opening → execute `SAY`, `DO`, `EVENT`, `freeform`.
   - Player moves location & triggers world development → `state.json` reflects delta while source pack stays unchanged.
   - Character knowledge (`knows` / `doesNotKnow`) included in turn prompt + dynamic learned fact stored in `state.json` only.
   - Idempotent retry on network failure (input preserved, no duplicate turn).
   - Server restart recovery (`createAppServer()` reopened on same `DATA_DIR` resumes exact `lastSeq`, `state`, and turns).
   - Truncated `turns.jsonl` line recovery.
   - Two concurrent sessions with zero cross-contamination.
   - Long-session rolling summary (40 mocked turns stays inside prompt byte cap).
3. **Browser E2E checks (Chrome, desktop `1280×800` & mobile `390×844`):** EN/ID, light/dark, zero console/CSP errors, draft-to-story launch, `SAY`/`DO`/`EVENT` turn flow, error retry with preserved input, state drawer inspection, reload/resume persistence.

## 5. Main Technical Risks

| Risk | Mitigation |
|------|------------|
| Local/smaller models returning invalid JSON for structured turns | Strict parser with single outer code-fence strip (matching M4), **safe prose-only fallback option** (store raw `narration` with empty `stateDelta` + warning instead of discarding a good response — see `M5_DECISIONS_REQUIRED.md`). |
| Prompt overflow on large multi-document packs | Dedicated byte budget per layer (canon excerpts, character state, summary, recent turns) so recent turns and player input are **never** silently dropped. |
| Provider `maxOutputTokens` truncating turn JSON | Default turn prompt asks for concise, complete responses; handle `finish_reason: 'length'` with clear retryable error preserving player input. |
| Editing/deleting source pack breaking active stories | Freeze baseline snapshot inside `session.json` on creation; read-only link to original `packId` for provenance only. |
| Accidental auto-canon pollution | Store all generated facts/events/knowledge deltas strictly under `data/sessions/<sessionId>/`; never write to `narratives/` or `characters/`. |
