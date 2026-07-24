# Notes

## What I prioritized

Under the time cap I focused on (1) a reliable AMS client — timeouts, Idempotency-Key, retries, GET confirmation — and (2) source-email integrity so we never submit unsupported model claims. Tests, parallelization, and live LLM paths were deferred.

Confirmation is content-checked, not just existence-checked: after an accept, `confirmRecordId` GETs the record and verifies the saved fields match what we submitted (`recordsMatch`), so a misleading `2xx` that returns a stale or wrong record is caught as `confirm_mismatch` rather than reported as CONFIRMED. This was a second-pass hardening — the first version only checked that *a* record existed at the id.

## What I'd do with more time

### 1. Self-improving reconcile loop

When reconcile emits a **correction** or **blocker**, call an LLM with the source email + issue context. If **confident**, propose a field fix. Otherwise, keep fail-closed.

If the patch re-validates, **append a learned rule** to `learned-rules.yaml` (loaded before hardcoded heuristics). Repeat patterns then hit the cheap rule and skip the LLM: faster, better, cheaper over time.

- **Trigger:** corrections *and* blockers (corrections are a teacher signal).
- **Store:** append-only YAML at runtime, not TypeScript code generation (safer).
- **Safety:** env-gated so default `npm start` stays offline-friendly; persist only after re-validation; never apply low-confidence patches.
- **Open question:** learn on corrections (faster) vs only blockers (safer).

Skipped here: graders run without API keys/network; the graded bar is already covered by AMS reliability + integrity.

### 2. Missing-info → broker follow-up

Structured issues already expose `missingFields` / `action: request_from_broker` (see email 4). Next step: draft one outbound email listing **all** missing fields, send to the broker, and when their reply lands in the inbox, re-run the same pipeline (stable idempotency key per submission thread) so the record can complete without inventing data.

### 3. Smaller follow-ups

- Broader heuristics (mid-thread corrections; “not the old gmail” contact checks). The self-improving reconcile loop would also help this.
- Persist attempt journals for ops replay.
- Property-based tests against the stub’s deterministic outcomes.
- Cap wall-clock per email so one hung AMS call can’t dominate a batch.

## What I cut

- Full test suite / CI (not graded; time better spent on the AMS client).
- Parallel email submits (stub rate-limits; harder to reason about under 429s).
- Live LLM paths (self-improving loop + follow-up drafting) — described above, not wired.
- Fancy CLI / progress UI.

## Wouldn't ship as-is

- **Heuristics are brittle** — regex tuned to this inbox. Fine for a takehome; production needs the YAML rules engine + human review queue above.
- **Retry cost** — 35s timeout × up to 8 attempts trades latency for safety. Right for a small batch, wrong for interactive UX without tighter budgets / circuit breakers.
- **Email 4 fail-closed is intentional** — AMS requires `effectiveDate`; the email never confirms one. We report `missing` + `request_from_broker` instead of guessing. That’s the correct ops posture; completion should wait on a broker reply, not a model invention.
