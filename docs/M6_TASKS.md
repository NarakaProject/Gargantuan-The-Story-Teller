# Gargantuan — M6 Tasks Checklist

- [x] Read-only architecture audit (`docs/M6_ARCHITECTURE_AUDIT.md`, `docs/M6_IMPLEMENTATION_PLAN.md`, `docs/M6_TASKS.md`)
- [x] M6.0: Bounded SSE/NDJSON parsers (`providers/stream-parsers.js`), native `generateStream()` on all 5 adapter factories (9 providers), `ProviderOrchestrator.executeStructuredStream()`
- [x] M6.1: Deterministic incremental narrative JSON extractor (`sessions/stream-extractor.js`)
- [x] M6.2 & M6.3: Shared two-phase session streaming pipeline + SSE routes (`/opening/stream`, `/turns/stream`)
- [x] M6.4: Streaming UI in `#gameplay`, batched DOM updates, smart auto-scroll, cancel/retry/session-switch isolation, EN/ID keys
- [x] M6.5: Live Chrome verification (5 PASS + live provisional card confirmed; MCP open-SSE click limitation noted), `docs/M6_REPORT.md`, commits, and clean public push
