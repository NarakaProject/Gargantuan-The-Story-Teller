# Gargantuan — M6.0.2 Report: Final Pre-Append Cancellation Boundary Fix

**Verdict:** `M6.0.2 COMPLETE`  
**Starting Baseline:** Local `main` @ `e6d90b65582411bec8304555317b1060e62740e0` / Public `main` @ `9df826cd79d13fcd04160cd4e83d736f76921cdf`

## Root Cause
In `sessions/service.js`, M6.0.1 added `if (signal?.aborted)` right after acquiring the Phase 2 `withSessionLock()`. However, both `_runOpeningPipeline()` and `_runTurnPipeline()` subsequently awaited `loadAndReconcile()` before invoking `appendTurn()`. If cancellation arrived while `loadAndReconcile()` was running, the pipeline could still proceed to durable append.

## Exact Fix (`sessions/service.js`)
Added a final synchronous cancellation check immediately before `this.sessionsStore.appendTurn(...)` with **zero intervening `await`** in both `_runOpeningPipeline()` and `_runTurnPipeline()`:
1. Acquire session lock.
2. Check `signal?.aborted` (fast exit before I/O).
3. Await `loadAndReconcile()`.
4. Run archive, idempotency, revision, sequence, and state-delta validation.
5. **Final synchronous `if (signal?.aborted)` check immediately before `appendTurn()`.**
6. Begin durable append and complete `writeState()` + `writeMetadata()` consistently (no cancellation checks after durable append starts).

## Deterministic Regression Test
Added `M6.0.2: aborts deterministically when signal aborts DURING loadAndReconcile() (opening & turn)` in `tests/integration/m6-streaming.test.js` (zero sleeps — instruments `loadAndReconcile()` directly to abort during Phase 2 call):
- Opening aborted during Phase 2 `loadAndReconcile()` → `REQUEST_CANCELLED`, 0 turns, `openingGenerated: false`, `historyRevision: 0`, no ghost flag.
- Normal opening succeeds (`1` turn, `committed_opening: true`).
- Normal turn aborted during Phase 2 `loadAndReconcile()` → `REQUEST_CANCELLED`, still `1` turn, `historyRevision: 1`, `recovered: false`.
- Pre-append abort confirms `appendTurn` was never invoked (`appendCalled === false`).

## Verification
- Focused M6 streaming tests: **4/4 PASS**
- Full M1–M6 regression suite (`npm test`): **155/155 PASS** (0 failures)
