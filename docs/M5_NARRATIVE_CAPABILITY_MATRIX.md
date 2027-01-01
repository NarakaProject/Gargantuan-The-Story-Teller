# Gargantuan — M5 Narrative Capability Matrix

**Baseline Audited:** Local `main` @ `c6cfa1a` / Public `main` @ `a482ae6` (read-only audit, 2027-01-01).

## Status Legend
- **IMPLEMENTED** — Verified in source and connected to the actual execution flow.
- **PARTIAL** — Some implementation exists, but important runtime behavior is missing.
- **FOUNDATION ONLY** — Supporting data structures, storage helpers, or interfaces exist, but the capability is not operational.
- **MISSING** — No meaningful implementation found.
- **UNCLEAR** — Available evidence is insufficient.

## Priority Legend
- **P0** — Required for a functional interactive narrative engine in M5.
- **P1** — Important improvement for narrative quality or long-session continuity.
- **P2** — Optional advanced capability that can wait for M6+.

| Capability | Current Status | Source Evidence | Main Limitation | Priority |
|------------|---------------|-----------------|-----------------|----------|
| **5.1 Story Initialization** | `FOUNDATION ONLY` | `characters/service.js:798` (`createSessionDraft`), `narratives/context-provider.js:41` (`getNarrativeContext`), `ui/js/views/new-session.js` | Stops at `SessionInitDraft` (`status: 'draft_awaiting_m5'`). No session record created, no frozen canon/character snapshot, no opening-scene generation, no entry into gameplay. | **P0** |
| **5.2 Narrative Turn Processing** | `MISSING` | `server/index.js:42` (`/api/sessions` → `501`), `providers/orchestrator.js:582` (`generate` hardcoded to `buildIntegrationPrompt` & `parseStructuredJsonOutput`) | No turn pipeline, no narrative prompt builder, no turn output parser, no idempotency/retry-with-preserved-input flow, no state-update validation. | **P0** |
| **5.3 SAY / DO / EVENT Semantics** | `MISSING` | `ui/i18n/en.json:240–243` (copy strings only); grep verified zero runtime logic | UI labels exist only as planned text. No input mode enum, no distinct prompt framing, no distinct response/state handling, no free-form classification option. | **P0** |
| **5.4 Character Consistency** | `FOUNDATION ONLY` | `characters/schema.js` (`profile`, `relationships`, `knowledge.knows`, `knowledge.doesNotKnow`, `temporalStates`), `characters/validator.js` | Strong start-of-session character model and pre-approval validator, but never fed into live turn prompts and has no dynamic knowledge-gain tracking during gameplay. | **P0** (injection) / **P1** (runtime knowledge updates) |
| **5.5 World Consistency & Canon** | `PARTIAL` | `narratives/schema.js` (`world.rules`, `world.facts`, `timeline`, `documents[]`), `narratives/context-provider.js:126–154`, `storage/narratives-store.js` | Source canon is immutable and safely isolated from writes, **but** `getNarrativeContext()` omits raw `.docs/` prose (titles/headings only), and there is no separate store for generated world developments vs established canon. | **P0** (doc excerpt access + canon/story separation) |
| **5.6 Narrative Continuity** | `MISSING` | `providers/contract.js:7` (`MAX_PROMPT_BYTES = 24 KiB`); no turn log or summarizer exists | No previous-turn context assembly, no rolling summary, no persistent key-facts tracker, no long-session windowing beyond `24 KiB`. | **P0** (recent turns window) / **P1** (rolling summarization) |
| **5.7 Story State** | `MISSING` | No session state schema or store exists (`data/sessions/` empty) | No structured tracking for location, present characters, story time/turn counter, active objectives, recent world changes, or optional condition/inventory fields. | **P0** (core minimal state) / **P2** (full RPG stats/inventory) |
| **5.8 Narrative Memory** | `FOUNDATION ONLY` | `storage/jsonl.js` (`appendJsonl`, `readJsonl`, `repairJsonl` unused in runtime); `characters/schema.js` (`knowledge`) | Append-only checksummed JSONL engine exists on disk, but the 5 memory tiers (immediate context, session history, persistent facts, character knowledge, rolling summary) are neither implemented nor separated. | **P0** (history + core state) / **P1** (summary + char knowledge log) |
| **5.9 Long-Running Story Support** | `FOUNDATION ONLY` | `storage/paths.js:132` (`data/sessions/` created), `storage/jsonl.js`, `storage/atomic.js` | Crash-safe file primitives exist, but players cannot pause, restart, resume, manage multiple independent sessions, or isolate sessions from concurrent pack edits/deletions. | **P0** (multi-session + restart resume) / **P1** (coherence past context window) |
| **5.10 Narrative Quality Controls** | `PARTIAL` | `narratives/schema.js` (`style.tone`, `genre`, `themes`, `guidance`), `providers/prompt-builder.js` (`trustBoundary` + JSON output schema) | Style guidance and trust-boundary prompt separation exist for character integration, but no narrative turn controls exist for player agency preservation, repetition reduction, pacing, voice cues, or optional narrative regeneration/edit. | **P0** (player-agency + anti-overwrite prompt contract) / **P1** (regenerate/edit & light quality nudges) |
| **5.11 Provider Execution Readiness** | `IMPLEMENTED` *(for M3)* / `PARTIAL` *(for M5)* | `providers/registry.js` (9 providers), `providers/orchestrator.js`, `providers/safe-http.js`, `vault/` | All 9 adapters, vault, pools, rotation, cooldowns, DNS pinning, and optional-key local models work cleanly — but `orchestrator.generate()` must be decoupled from `buildIntegrationPrompt()` / `parseStructuredJsonOutput()` before M5 can call it. | **P0** |
| **5.12 Gameplay & Resume UI** | `MISSING` | `ui/js/app.js:12,19` (`#gameplay` and `#history` planned stubs) | No reading-first story canvas, no `SAY`/`DO`/`EVENT` composer, no turn retry preserving input, no collapsible state/summary drawer, no session switcher/resume list. | **P0** (gameplay + resume) / **P2** (M7 export/previewer) |

## Summary Count

- **IMPLEMENTED:** 0 pure narrative capabilities (1 supporting infrastructure layer: multi-provider engine, needing small task-neutral decoupling for M5)
- **PARTIAL:** 2 (`World Consistency & Canon`, `Narrative Quality Controls` — foundations exist, runtime execution missing)
- **FOUNDATION ONLY:** 4 (`Story Initialization`, `Character Consistency`, `Narrative Memory`, `Long-Running Story Support`)
- **MISSING:** 6 (`Narrative Turn Processing`, `SAY/DO/EVENT Semantics`, `Narrative Continuity`, `Story State`, `Gameplay & Resume UI`, plus active `Session` lifecycle)
- **UNCLEAR:** 0 (all claims directly verified in repository source)
