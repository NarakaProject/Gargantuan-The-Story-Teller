# Gargantuan — M6.0.1 Report: Cancellation-vs-Commit Race Hotfix

**Verdict:** `M6.0.1 COMPLETE`  
**Starting Baseline:** Local `main` @ `7ae89dcbe4d6baa7ee4bbff747f4ffc51f890107` / Public `main` @ `f5aec9c110e209252ec6f673399dea399446fcc8`

## Root Cause
In `sessions/service.js`, both `_runOpeningPipeline()` and `_runTurnPipeline()` passed `signal` to provider generation, then reacquired `withSessionLock(sessionId)` for Phase 2 without rechecking `signal.aborted`. If the client cancelled or disconnected after provider generation finished and while Phase 2 waited for the session lock, Phase 2 could still append the turn and update `state.json`/`metadata.json`.

## Fix Applied
- Added `if (signal?.aborted) throw makeError(499, 'REQUEST_CANCELLED', ...)` at the very start of Phase 2 inside `withSessionLock()` for both `_runOpeningPipeline()` and `_runTurnPipeline()`.
- Guarded final `extractor.finish()` tail emission with `!signal?.aborted`.

## Commit Linearization Boundary
- **Before durable append begins:** Cancellation wins deterministically — throws `499 REQUEST_CANCELLED`, appends nothing to `turns.jsonl`, leaves `state.json`, `metadata.json`, `historyRevision`, and summaries untouched, and releases locks/permits cleanly.
- **After durable append begins:** Commit completes atomically (`state.json` and `metadata.json` written consistently) rather than attempting unsafe partial rollback.

## Regression Coverage
Added deterministic barrier-synchronized test in `tests/integration/m6-streaming.test.js`:
- `M6.0.1: aborts commit deterministically when signal aborts while waiting for Phase 2 session lock (opening & turn)`
  - Opening race: provider completes → Phase 2 lock held → signal aborted → lock released → throws `REQUEST_CANCELLED`, 0 turns, `openingGenerated: false`, no ghost flag.
  - Normal opening succeeds without cancellation.
  - Turn race: provider completes → Phase 2 lock held → signal aborted → lock released → throws `REQUEST_CANCELLED`, 1 turn, `historyRevision: 1`, `recovered: false`.
  - Post-commit abort (aborted immediately after `appendTurn` returns): commit completes cleanly with matching `state.lastSeq === metadata.lastSeq` and `recovered: false`.

## Acceptance Gate Results
- Full test suite (`npm test` — unit + UI + integration): **149/149 PASS** (verified below).
- Zero changes to streaming wire protocol, narrative parsing, provider adapters, or UI behavior.
