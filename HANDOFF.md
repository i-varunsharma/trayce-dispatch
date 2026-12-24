# Trayce handoff

Current baseline is a portable Node.js 24 JavaScript backend with a SQLite queue, a separate worker thread, SSE, optional Gemini tool selection and a local classifier. No external packages or paid model APIs are required. Local configuration, data, previous cloud project IDs and build outputs are deliberately excluded.

## First local session

1. Confirm the checkout and origin. Check which files already existed before importing. Review .gitignore before generating an environment file.
2. Run npm run setup, npm test and npm start. In another terminal run npm run demo. Check /health, /docs and /openapi.json.
3. Trace POST /api/orders from local/server.js through worker/index.js to worker/orders.js and the unique database constraint. Explain why retrying the same key is safe.
4. Independently review concurrency, stale offers, webhook replay, location queries, support grounding and the event stream. Verify the API against the supplied challenge brief.
5. Decide whether to publish after local review. No GitHub push, Railway rollout or Vercel deployment is implied by this handoff.

## Next checkpoint

- Local branch and last commit
- Files changed and reasoning
- Tests run and observed results
- Open bugs and assumptions
- Single next task and who is editing

Never paste credentials, private details or signed request bodies here.

## Phase 0 checkpoint · 2026-12-23

- Local branch `main` has no commits. All 33 starter files were untracked on arrival. `origin` is configured but the local `origin/main` ref is absent. Remote state was not checked. Nothing staged, committed, pushed or deployed.
- Only this handoff was edited. No application changes. No nvm found. Verified the official macOS arm64 Node 24.24.0 archive against its SHA-256 checksum. The ignored `node_modules/.node24` contains Node and npm 11.21.3, with a local `node_modules/.bin/node` link for npm scripts. The default shell still uses Node 22.15.0. Removing node_modules removes this local runtime.
- `npm run setup` created an owner-only .env. Git ignores it, data/, SQLite files and node_modules/. JS syntax checks passed. The first sandboxed `npm test` failed all 7 during server startup (loopback listen EPERM). With localhost access, 7 passed, 0 failed, 0 skipped, 0 cancelled, 0 todo in 3.415 seconds.
- `npm start` was left listening on 127.0.0.1 port 3000 at handoff. GET /health, /docs and /openapi.json returned 200. Health reported ok and zero queued. The HTML included the offline reference and the OpenAPI 3.0.3 document listed 12 paths.
- `npm run demo` in a second terminal completed one synthetic order for 180. SQLite confirmed payment, rider assignment, DELIVERED and no pending dispatch job. No load or production checks performed.
- No active editor. Next task, when requested, is a read-only review of competing rider acceptances in worker/dispatch.js and tests/dispatch.test.js.

## Phase 2A checkpoint

- Created local baseline `6aed683` on `main` before editing dispatch. Verified the configured origin locally. The local upstream ref is absent. No remote changes or deployment. All environment files (including the blank example), data and local runtime remain outside the commit. Phase 2A edits are uncommitted.
- `worker/dispatch.js` checks READY orders for offline pending or assigned riders before draining due jobs. The worker uses SQLite time, with silence of at least 60,000 ms counting as offline. Recovery runs in batches of up to 12 by default. A fresh ping or a changed owner, offer or order state can prevent revocation under the write lock.
- A single transaction marks the old offer CANCELLED, clears the assignment and sets due_ms. The existing one_winner index remains intact. SQLite changes() ties each requeue to the immediately preceding guarded offer update on the same connection. Keep those statements adjacent. Already expired pending offers follow the normal expiry path.
- PICKED_UP stays assigned. The existing admin delays view reports LOCATION_STALE while the rider is offline. This is a live flag in the existing 200-order view, without a separate persisted incident or notification. No API, schema, AI, payment, SSE or deployment changes.
- `tests/recovery.test.js` initially had 9 failures and 1 pass on the baseline. After recovery, 17/17 passed including the original seven. Added two more cases for a delayed worker and a pickup already in flight. Final Node 24.24.0 `npm test` passed 19/19 in 3.395 s with no failures, skips or cancellations. Separate recovery rerun passed 12/12. Tests used temporary databases and loopback servers. Verified rollback by forcing requeue failure and tested 59,999 vs 60,000 ms with a fixed SQL clock.
- SQLite EXPLAIN QUERY PLAN on the migrated schema used live_orders for READY, one_open for pending offers, the actor primary key and dispatch_jobs for due work. Cost still depends on the active READY population. No load test performed. The existing local server on port 3000 was left untouched and predates the fix.
- No active editor. Next task is to review the Phase 2A diff and new test file before a separate local fix commit.

## Phase 2B checkpoint

- Reviewed the Phase 2A diff and reran all 19 tests successfully. Committed recovery and the sanitized .env.example locally as `201face` on main. Read-only GitHub `git ls-remote origin` succeeded with zero advertised refs. No push or deployment. Local secrets, runtime and databases remain ignored.
- `worker/orders.js` now records the first matching receipt on a cancelled order without reopening or dispatching it. A guarded SQLite update retains unique payment IDs. Migration `0002_payment_reconciliation.sql` adds late_payment_ms and a payment_reconciliation view covering either commit order. A late receipt returns 200, paid=true and CANCELLED. A duplicate returns 409. Reconciliation is manual. No provider charges or refunds.
- Preserved raw-byte Web Crypto HMAC verification and tested malformed, forged, stale, future and replayed signatures. Hardened JWT claim checks, order amounts, quantities, coordinates, actor capacity, optional offer bodies and order fingerprint validation. Reviewed role/ownership checks, concurrent idempotency and cancellation. README and OpenAPI document the changes. All 12 paths remain. No AI, SSE, geo index or dispatch recovery changes.
- Public evaluation and webhook quotas use the direct socket address from local/server.js. Forwarded headers are ignored. Limits are local to one process with fixed minute windows and a 10,000-key cap. Reverse proxies can share a quota across clients. No hosted traffic testing.
- Before fixes, the first 13 new tests had 7 failures. Two more reproduced an order metadata stack overflow and malformed offer acceptance. Two later tests confirmed a capacity and documentation gap. A sandbox-only loopback denial was retried with local socket access. Added migration coverage for pre-existing receipts. Final Node 24.24.0 npm test passed 37/37 (19 existing, 18 new) in 3.542 seconds, zero failures, skips or cancellations.
- Restarted only the verified outdated development server. The new local process listens on 127.0.0.1 port 3000. GET /health, /docs and /openapi.json returned 200. Checked the new webhook schema, migration, SQLite WAL and quick_check (ok). Tests used synthetic fixtures.
- No active editor. Next task when requested is to review reconciliation operations and proxy quota sizing before any hosted evaluation.

## Phase 3A.1 and 3A.2 checkpoint · 2026-12-24

- Started from clean main at `0e43f09`. Changes remain local and unstaged. No commit, push, deployment, dependency installation or Gemini integration. Development server and data were left untouched. Migration 0003 applies on the next normal server startup.
- `drizzle/0003_order_events.sql` adds order_events, indexes, transition triggers and a nullable pickup estimate. SQLite records events inside the original statement or existing BEGIN IMMEDIATE batch. Rider and offer IDs distinguish assignment cycles. Old rows receive no fictional history. A late payment leaves the cancellation event intact. Payment replay uses a targeted guard so history constraint failures cannot be silently ignored.
- `worker/common.js`, `worker/orders.js` and `worker/tracking.js` share the travel estimate formula. Pickup stores an estimate only with a fresh assigned rider observation. Tracking and delay facts for a support request use one authorized SQLite snapshot. The normal order and SSE paths skip event lookups.
- `worker/delays.js` and `worker/support.js` share rules across support and admin. Existing delay_reason and admin age_seconds remain. New clocks separate order age, stage age, time ready, current assignment search and rider ping age. Only an assignment revocation restarts the search after readiness. No claimed root cause. README and worker/docs.js describe the fields. Operational defaults are 120/180/1200/180/420 seconds for payment, restaurant acceptance, preparation, dispatch and pickup. Transit uses the pickup estimate plus 300 seconds. Fixed rider offline and offer deadlines remain 60 and 30 seconds.
- Node 24.24.0 npm test passed 37/37 before changes in 3.484 s. Initial eight regression tests failed on the baseline. Focused runs passed 10/10 then 14/14. Final npm test passed 52/52 in 3.685 s, zero failed, skipped or cancelled. New tests/history.test.js and tests/delays.test.js cover concurrent retries, rollback in both directions, temporary v1/v2 database copies migrated twice, legacy unknowns, repeated recovery, threshold boundaries, ETA stability and response compatibility. No existing test changed. Syntax and whitespace checks passed. SQLite query plans used latest_order_event, order_timeline, live_orders and offer_history.
- Limitations include unknown legacy durations, heuristic thresholds and ETA, and the existing 200-order admin limit. No load testing. No active editor. Next task when authorized is to review this diff before adding read-only AI tools.

## Local release candidate · 2026-12-24

- Started on clean main at d51fe8c. Event history and delay classification were already committed. Baseline 52/52 on Node 24.24.0. Local commits use the configured GitHub noreply identity. No push, deployment or public provisioning. Work uses disposable SQLite databases and loopback ports. The pre-existing development process and database remain untouched.
- cdd05d3 wakes a worker after READY and limits recovery to pending or assigned work. Migration 0004 adds ready_assignments and covers due-time ties. 764fa68 adds Gemini selection with authorization before the network call, an independent fresh snapshot after the call and local multilingual fallback. No Gemini key was available. Live verification remains pending.
- f6d4047 adds per-order SSE fan-out, worker recovery notifications, a five-second safety refresh, heartbeat and readiness checks. 83b70fe adds historical auditing, a real deadline smoke test, geo fixtures and HTTP benchmarks. 6752861 adds migration 0005 for active work, a same-shop route tie-break, HTTP allocation changes, operational checks and CI.
- 75/75 tests passed with zero skips or failures in 2.539 s. A fresh git archive started via npm start with injected settings and no .env. Health, docs and OpenAPI returned 200, the demo delivered and the temporary DB passed integrity_check after SIGTERM. The first 300-order load test delivered all 300 with 2,400 events, zero overlapping owners or overloads. The full npm run verify passed with 75/75 tests in 2.462 s, all auxiliary benchmarks and the wall-clock smoke scenario.

- On resuming, HEAD and the local origin/main reference were both b4164a9. That intervening commit already included the draft docs and corrected benchmark timing and peak accounting. It was preserved. No publication action was taken by this agent.
- After the measurement fixes, reran burst, dense, distributed and 300-order scenarios. All delivered every order. The 300-order run submitted through READY in 119.607 s and finished in 122.444 s. Offer p50/p95/p99/max 2/4/7/22 ms, acceptance p95 798 ms. All 2,400 events audited, no capacity or ownership violations, no remaining jobs or reservations, no 429 or 5xx. See docs/PERFORMANCE.md for the complete measurements. The real-clock run observed one expiry and one valid reassignment in 21 events. In the 100-stream shared-order case, movement p95 was 4 ms with zero registered subscriptions after disconnect.
- Review priorities include location p99 of 402.39 ms, 6.314 s p95 offer wait in the capacity burst, process-local quotas behind shared proxies and the limited scope of the route tie-break. Live Gemini, hosted CI, Railway volume persistence, public proxy streaming and deployment health remain unverified. The next task is independent review before any authorized publication. No active editor.

## Live support verification

- Supersedes the local Gemini verification pending item above. Tested the authenticated POST /api/support/ask handler against disposable SQLite order data and the real gemini-3.5-flash-lite endpoint. Used the default model and a test-only one-second dispatch delay threshold. A foreign customer received 403 before any provider request.
- Three HTTP 200 responses each contained one native argument-free function call. English selected get_tracking on an unassigned READY order, with unknown ETA (1,466 ms, 130 tokens). Hindi selected get_delay_evidence, reported DISPATCH_DELAY and kept the cause unconfirmed (1,091 ms, 130 tokens). Hinglish selected get_tracking after pickup, with a 400-second estimate (789 ms, 132 tokens). Timings include the local handler. Total provider usage was 360 prompt and 32 candidate tokens. Billing tier was not independently verified.
- For all three, source was gemini and the selected tool executed against current authorized data. Trayce rendered the answers. A simulated network failure returned source local and preserved the same PICKED_UP status and ETA in 2 ms. Key-excluded regression run passed 75/75 including mocked timeouts, 429, 5xx and invalid tool calls. No failures, skips or cancellations. No application change required.
- The private setting is available to new local starts. The tracked template stays blank. The key was absent from the index, tracked files and reachable Git history checked. Next verify hosted credentials and network access after authorized deployment. No push or deployment performed.

## Final pre-deployment hardening · 2026-12-24

- Verified a clean 6dac004 baseline with Node 24.24.0 and 75/75 tests. No production or development databases were used. The tracked environment template contains a timeout default only, with credentials blank. No deployment, push, paid resources or history rewrite.
- 82f53e2 adds validated Railway binding and bounded quota overflow with an authenticated peer ceiling. 9075f89 adds worker release hints, pressure-aware surge, same-shop job ordering and repeatable benchmarks. a7bdc0e moves API writes to a bounded worker and profiles SQLite without changing synchronization, WAL checkpoints or payment durability. 01e9fe5 adds a shared 4 s Gemini deadline, limited gateway retry, selected_tool and localized evidence.
- Reproduced the key-exhaustion, dispatch and support regressions before fixing them. The final npm run verify exited zero. All 90 tests passed in 6.048 s, no failures, skips or cancellations. Fresh startup and upgrades from versions 1–4 passed. A clean Git export started with npm start, no HOST and PORT=0. Health, docs and OpenAPI returned 200 with 12 documented paths. The demo delivered and survived shutdown, five migrations were present, integrity_check was ok and there were no foreign-key violations.
- The 300-order run reached READY by 119.616 s and completed at 122.428 s with 2,500 pings. All 2,400 events passed replay and final-row checks. Zero duplicate owners, overloads, 429s, 5xx, pending offers or queued jobs. Offer p50/p95/p99 1/7/7 ms. Acceptance p95 802 ms includes polling. Location p99 91.26 → 9.09 ms. Max loop delay 365.43 → 20.15 ms. Peak RSS increased from 103 to 154 MiB. See docs/PERFORMANCE.md for costs, cohorts and remaining limits.
- Ten capacity releases measured p95 1,511 → 4 ms on the final repeat. The three-worker fixture made six expanded searches, two offers outside normal radius and three compatible pairs with zero violations. Real 30 s expiry and 60 s offline smoke passed with one expiry and one reassignment. Preserved 409 duplicate acceptance and webhook replay, exact deadlines and unauthenticated evaluation provisioning when enabled.
- Latest private live check used three synthetic requests. English and Hindi selected Gemini tools in 1,174 and 3,688 ms. Hinglish reached the 4 s deadline, so the live success check failed for that case. The local fallback returned correct pickup and ETA evidence in 4,004 ms. Simulated outage returned local evidence in 2 ms. Unauthorized customer received 403 before any provider call. No further live quota was used.
- Next task is review of this local diff before authorized publication. Size Railway memory for writer overhead, verify persistent volume, public SSE, worker health, CI and provider availability on the host. Watch proxy quotas, high-cardinality counter collisions, queue saturation and long readers. No active editor.
