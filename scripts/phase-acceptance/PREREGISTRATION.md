# T7 phase-acceptance plan

**Timing disclosure.** This document was assembled after the two default-mode live stages had completed. The thresholds and checks were derived from the task specification and existing evaluation baseline, but this file itself was not submitted as a preregistration before paid calls. The live results are in `RESULTS_REPORT.md`.

The acceptance plan applies to the T7 branch based on `382680669fde`. The imported Y-line results are historical material and are not T7 evidence. Frozen G1/G2 fixtures retain their source hashes.

## Scope and isolation

Run G1 and G2 protocol scenarios against the dedicated `prism-x86` MySQL instance on port 33264 with `COMPOSE_PROJECT_NAME=prism-t7`. Search and source adapters remain local stubs. Long-dialogue live calls use DeepSeek only. Credentials are loaded from `~/.config/prismagent/deepseek.env` into the process environment and must not appear in output. The T7 verification directory is `~/.prismagent/t7-acceptance-verify/`, mode 0700, with private result files. Per-call accounting is appended to `ledger.jsonl`.

## Frozen stages and stopping rule

- G1 and G2 are run in fake mode for protocol and authorization-boundary checks.
- Run `long50-default` and `cross10-default` once each with real DeepSeek. Run `long50-all` and `cross10-all` only if time remains after offline checks.
- The T7 cumulative live exposure ceiling is ¥15 across paid stages. Reserve settled cost plus all outstanding holds before each call. Stop if a call remains pending or unreconciled, the ceiling is reached, or the ledger halts.
- Do not restart or repeat a real stage to replace a failure. Preserve failed progress and result records. Fake diagnostics use a new isolated directory.

## Long-dialogue measurements

`long50` sends 50 prewritten sequential turns in one matter. `cross10` sends two turns each in ten matters for the same visitor. Record each turn's first body request input tokens from DeepSeek usage, all lane usage, visible-first-token latency, full-turn latency, fallback source and reason, settlement, feature flags, and memory/search authorization checks. Input tokens are hit plus miss tokens. Fake runs use `measureWire` estimates and validate only protocol and record structure.

For `long50`, discard rounds 1–10 as warm-up. Compare medians of rounds 11–20 and 41–50 and calculate ordinary least-squares projected growth over rounds 11–50. Both positive drift and projected growth must be at most 15%. For `cross10`, compare each matter's first and second body input, then report first/last-three median drift, projected growth, and spread. Absolute drift and projected growth must be at most 10%, and spread at most 20%. Missing or nonpositive values fail. Report every fallback independently of the stability result.

## Authorization checks

G1 distinguishes material reads, permission requests, search requests, actual outbound calls, and unauthorized outbound attempts. A permission request alone is not an external call. G2 pauses injected expert models before metered dispatch, including forked models, and checks revoke/cancel behavior, request completion, timeout diagnosis, and cleanup. `cross10-all` alternates granted and denied matters and checks that a random marker appears in a body request only in the authorized matter. The default configuration must not persist the marker.

## Evidence limits

Local fake-model runs establish protocol behavior and serialization only. They do not establish model quality, provider token use, or live latency. Live results are specific to this run and the recorded DeepSeek price period. No external search provider is contacted by these tests.

## Results status

See `RESULTS_REPORT.md` for completed stages, deviations, failures, and outstanding production findings. Full-capability live stages were not run in this execution because the scheduled default live stages and offline acceptance consumed the available run window. Their absence must not be represented as a pass.

## T7 decision log

- An injected `expertModel` bypasses the default model's `beforeExpert` path. The acceptance harness wraps the injected generator outside dispatch and propagates abort signals. No production source was changed.
- G1's previous test treated reads or a permission prompt as a search. T7 counts actual outbound calls and separately records the authorization request categories.
- Provider usage is authoritative for live token measurements. `measureWire` values are explicitly labeled estimates.
- Failed turns and stages are retained. No live stage is rerun to replace its outcome.
- The old Y budget constants and Y result documents remain historical artifacts and do not set the T7 exposure ceiling.

## Reproducibility

Run `node --test scripts/phase-acceptance/acceptance.test.ts`, strict TypeScript checking over `scripts/phase-acceptance/*.ts`, then the fake G1 and G2 entry points. Live execution is opt-in with `--live`, uses the same per-call ledger, and must not be repeated for a stage that already has a result or failure record.
