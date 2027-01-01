# Gargantuan — M5 Decisions Required

Only questions that genuinely require product-owner input (not determinable from source code) are listed here.

---

### D1. Prompt Byte Budget for Narrative Turns
- **Question:** `providers/contract.js:7` sets `MAX_PROMPT_BYTES = 24 * 1024` (24 KiB) for Character Integration. Should M5 keep `24 KiB` or raise the narrative turn budget?
- **Options:**
  1. **Keep `24 KiB` (~6K tokens):** Safe for small free-tier/local models (4K–8K context), forces tighter summarization earlier.
  2. **Configurable per-session/default `48 KiB` (~12K tokens) *(Recommended)*:** Better room for canon excerpts + character knowledge + recent turns + summary while remaining safe for Groq/Gemini/OpenAI/Anthropic/modern Ollama models; still clampable lower for small local models.
  3. **Fixed `96 KiB+`:** High risk of silently exceeding smaller local/free-tier context windows and slower generation.
- **Consequence:** Too small degrades story memory; too large breaks small local models.
- **Recommendation:** **Option 2** — default `48 KiB` for narrative turns (leaving M3 integration at `24 KiB`), with a clean per-session or provider-side config constant.

---

### D2. Automatic vs Manual Rolling Summarization (M5.4)
- **Question:** How should long-session summaries be triggered — automatically using an extra AI call, or manually by the player?
- **Options:**
  1. **Automatic every *N* turns (e.g. 12–15) *(hidden extra cost)*:** Effortless continuity, but silently consumes extra API quota/tokens on every interval.
  2. **Manual button + opt-in auto-summarize toggle (off by default) *(Recommended)*:** Predictable token spend (consistent with M4.2.1's principle of zero unexpected API requests), warns when unsummarized history nears the prompt budget so the player clicks **Summarize** — or flips auto-summarize on if using local Ollama / unlimited quota.
  3. **Manual only:** Full control, slightly higher friction during very long sessions.
- **Recommendation:** **Option 2** — manual button with clear nudge + opt-in auto-summarize setting per session.

---

### D3. Handling Malformed JSON on Narrative Turns
- **Question:** If a model (especially a local 7B–8B model) returns great story prose that breaks the expected JSON envelope (missing braces or unquoted text), should Gargantuan reject the turn or accept it as prose-only?
- **Options:**
  1. **Strict reject (same as M3):** Guarantees structured `stateDelta`, but frustrates players on smaller local models.
  2. **Hybrid: strict parse, safe prose-only fallback with advisory warning *(Recommended)*:** If output is valid JSON with forbidden keys/bad types, reject invalid delta fields; if output is plain readable narrative prose with no JSON envelope, preserve it as `narration` with `stateDelta: {}` and a quiet warning badge (*"No state updates parsed"*), keeping the player's story moving smoothly.
  3. **Auto-retry once with repair prompt:** Adds latency and doubles token usage on flaky models.
- **Recommendation:** **Option 2** — keeps storytelling responsive on local models while still strictly guarding authoritative `state.json` against unsafe deltas.

---

### D4. Default Turn Interaction Mode & `freeform` Availability
- **Question:** Which input mode should be selected by default in the Gameplay composer, and should `freeform` (natural language) ship in M5.2 alongside `SAY` / `DO` / `EVENT`?
- **Options:**
  1. **`SAY` / `DO` / `EVENT` only (default `DO`):** Maximum clarity and strict mechanic separation; slightly more clicking for players who mix speech and action in one line.
  2. **`SAY` / `DO` / `EVENT` + `Freeform` (default `DO` or last used) *(Recommended)*:** Preserves sharp mechanics for `SAY`, `DO`, and `EVENT` while honoring `ui/i18n/en.json:240` (*"Say, Do, Event, and natural-language input"*) so players can also type combined dialogue+action naturally.
  3. **Chat-like `Freeform` only:** Defeats Gargantuan's distinct narrative engine identity.
- **Recommendation:** **Option 2** — ship all 4 modes with `SAY` / `DO` / `EVENT` prominently separated and `Freeform` available as an explicit fourth option.

---

### D5. Turn History Editing / Regeneration Semantics
- **Question:** Should players be able to regenerate the last AI turn or manually edit `state.json` fields during M5?
- **Options:**
  1. **Append-only turns + no regenerate in M5:** Simplest implementation; frustrating when a model outputs a weak or off-tone response.
  2. **Support `Regenerate Last Turn` (preserving superseded record in audit log) + manual edit for key `state.json` fields *(Recommended)*:** Directly improves real storytelling satisfaction and gives players a reliable escape hatch for model mistakes without corrupting history.
  3. **Full tree branching / arbitrary rewind from any turn:** Major UI and state-snapshot complexity better deferred to M7+.
- **Recommendation:** **Option 2** — ship **Regenerate Last Turn** + editable location/time/objectives/notes in the state drawer as part of M5.3/M5.4; defer branching trees to M7+.

---

### D6. Opening Scene on Session Creation
- **Question:** Should clicking **Start Story** automatically trigger the AI to generate the opening scene immediately, or create the session paused at `turnCount: 0` with an explicit **Generate Opening Scene** button (plus option to write a custom opening)?
- **Options:**
  1. **Auto-generate opening immediately upon Start Story *(Recommended when provider is ready)*:** Smoothest player onboarding; show explicit error + retry / write-manual-opening button if generation fails or provider is not configured.
  2. **Always require a second click (and allow manual opening):** Zero unexpected API calls, one extra click.
- **Recommendation:** **Option 1** when the user explicitly clicks **Start Story (Generate Opening)** with a clear label, paired with a **Start with Custom Opening** option so players with locked vaults or custom intros can begin immediately without an AI call.

---

### D7. Source Document Excerpt Strategy in M5.0
- **Question:** When pulling prose from multi-document `.txt`/`.md` Narrative Packs (`getDocumentExcerpts()`), what selection heuristic should M5.0 use?
- **Options:**
  1. **Include first *K* bytes of each document in pack order:** Simple, misses relevant sections buried deep inside large lore docs.
  2. **Deterministic keyword + entity/location/character-name section matching with order-based fallback *(Recommended)*:** Zero runtime deps, zero embeddings needed, matches sections mentioning the active location, present characters, or words from the player's latest turn, capped strictly by byte budget and preserving full provenance.
  3. **Add external embeddings / vector store / LLM retrieval call:** Breaks zero-dependency or local-first simplicity and adds latency/cost per turn.
- **Recommendation:** **Option 2** — deterministic section scoring with provenance; revisit embeddings only if real multi-MB testing later demonstrates a concrete gap.
