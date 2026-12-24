# Trayce performance and complexity

## Measurement scope

Use Node 24 and run `npm run verify` from the repository root. Each service uses a new temporary directory, random signing credentials, an ephemeral loopback port and its own SQLite WAL. No live Gemini calls. `npm run benchmark -- 300 100 120` reproduces just the evaluation workload. The harness checks every delivery via HTTP, replays the committed history and checks foreign keys and SQLite integrity. A broken invariant or missed 300-order submission window fails the run.

The figures below are individual local runs on macOS arm64, Node 24.24.0. The client and service share a machine. Durations include scheduling and local contention. Synthetic orders have small payloads and a short simulated delivery. No claim of sustained capacity, public-network latency or success on the competition infrastructure follows from these measurements.

## Earlier comparable measurements

| Experiment | Original | Changed |
| --- | ---: | ---: |
| 200 orders / 100 riders / 120 seconds, one worker, original simulator, READY to offer p95 | 141 ms | 2 ms |
| Same experiment, delivered | 200 | 200 |
| Same experiment, total time | 123.549 s | 123.734 s |
| 10,000 waiting without reservations, idle drain p95 | 0.834 ms | 0.032 ms |
| 100 streams, same order, idle DB reads in 2.4 s | 300 | 0 |
| Same streams, pickup / movement p95 | 616 / 751 ms | 12 / 4 ms |
| 100 distinct orders, pickup / movement p95 | 574 / 730 ms | 1 / 1 ms |

The first two dispatch runs used the same original simulator before adding the new audit and exact five-second ping scheduling. A post-commit hint removes most idle polling latency. The simulator deliberately paces submission, so total time changed little. The idle microbenchmark uses an in-memory DB, ten warmups and 100 timed no-work calls. It isolates the partial-index change. The SSE comparison used the same handler instrumentation before adding forced GC to the separate memory experiment. Five-second recovery reads still occur on longer idle streams.

## Query plans and geography

`npm run benchmark:geo` intercepts the actual INSERT SELECT and prints SQLite EXPLAIN QUERY PLAN. The following sample uses two warmups and 20 measured one-job drains per fixture, including transaction and event writes, in memory. Candidate counts describe the generated geometry in the latitude range and true circle before eligibility. They are not SQLite VM instruction counts.

| Riders | Dense p95 ms | Distributed p95 ms | Distributed band / circle | Outside radius p95 ms | Offline p95 ms | Full p95 ms |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 0.20 | 0.13 | 10 / 9 | 0.12 | 0.11 | 0.16 |
| 1,000 | 0.90 | 0.18 | 100 / 71 | 0.27 | 0.17 | 0.80 |
| 10,000 | 7.76 | 0.42 | 1,000 / 71 | 1.80 | 0.49 | 6.49 |

The 100-rider dense p95 with 50,000 prior deliveries and 400,000 events was 0.24 ms. The fixture isolates query cost, separate from sustained WAL writes. At 10,000 dense riders the earlier query measured 6.86 ms p95. The additional route preference costs a candidate lookup and the measurements vary. Full clusters remain the worst case. All dense, offline and full fixtures have R points inside the circle. The outside fixture keeps R points in the latitude band and zero in the circle.

- The planner searches the order and shop primary keys, then `nearby(role,lat,seen_ms)` by role and latitude range. Freshness is residual within that range. The sphere chord uses all three precomputed coordinates including longitude. No planar longitude cutoff excludes points at the date line or poles. A separate longitude inequality cannot narrow the contiguous latitude range in this B-tree. An R-tree would require another write on every ping and synchronization on migration. Revisit it if wide bands, repeated saturated batches or write lock time become material.
- Candidate checks use `one_open`, covering `active_rider` and `reservations`, `offer_history` and `ready_assignments`. ORDER BY still needs a temporary B-tree. LIMIT 1 keeps only the best rank with SQLite's top-one plan. There is no constant-time nearest-neighbour assumption.
- The idle worker plan is regression-tested. `one_open` and `ready_assignments` enumerate only live reservations and assigned READY orders. `dispatch_jobs(due_ms,id)` avoids a temporary sort for equal due times. Read candidates can race. The write transaction rechecks eligibility, offer identity and deadlines.
- Operations previously sorted active rows across multiple statuses. The new plan scans `open_by_update` in desired order and stops at 200. Event probes use `latest_order_event`. The separate `live_orders` index remains available for the cancellation reconciliation view. Partial indexes reduce closed-history overhead but add maintenance on relevant state changes.

## Cost model

R counts riders, K riders in the latitude band, O orders, A active orders, F offers, E events, S subscriptions and Q non-null dispatch jobs. N counts all actors, P pending offers, U assigned READY orders, W watched orders, L active or reserved slots for a rider, H offers for one order, B input or serialized row bytes, and M returned events. Logarithms denote indexed tree access, with at least constant work. Costs exclude network and lock wait. Auxiliary space excludes persisted rows, WAL, shared SQLite pages and common B-tree cursors. The SQLite page cache, transaction dirty pages, JavaScript objects and transport buffers add to RSS.

| Operation | Expected work and worst-case driver | Extra space and storage change |
| --- | --- | --- |
| Create order | Validate and hash B bytes, sort canonical object keys up to O(B log B), actor probes O(log N), unique order indexes O(log O), plus event | O(B) scratch with bounded depth. One row, indexes and event |
| Idempotency | Unique (customer_id,idem) lookup O(log O) plus canonicalization and comparison even on replay | O(B), no new row on retry |
| Retrieve order | Primary key and shop/rider lookups O(log O + log N + B) | O(B) response, no growth |
| Change status | Guarded read/write O(log O + log A + log Q), optional offer O(log F), events below | O(B), constant changed rows |
| Payment verification | Raw HMAC and parsing O(B), 64 KiB limit | O(B), one chunk usually reused |
| Payment deduplication | Unique payment ID and order probes O(log O), plus event | O(B) response, one receipt field per paid order |
| Location write | Constant spherical math, primary and nearby index O(log N), plus fan-out below | O(1), replaces latest fix |
| Nearest eligible | O(log N + K × (log A + log F + log U + L)) including per-candidate load, history, compatibility and top-one ranking. K can reach R. A full sort would cost O(K log K) | Constant top-one state, possible temporary SQLite sort space up to O(K), one offer and event if found |
| Capacity | Two active status ranges and unexpired reservations O(log A + log F + L) | O(1) counts. Configured capacity at most ten |
| Pending offers | Rider range then order probes and created-time sort O(log F + L log O + L log L) | O(L) result, no growth |
| Accept | Offer, actor, active capacity and order probes O(log F + log N + log A + L + log O), index writes plus event | O(B), updates two rows |
| Expire | Unique open offer lookup and state index writes O(log F), plus event and retry | O(1), keeps expired record |
| Offline recovery | O((P+U) log N) worst discovery pass, limited to 12 matches, then indexed rechecks and writes per match | O(12) batch, revocation events |
| Queue consumption | O(log Q + b) normal discovery, then b selections and updates, b ≤ 12 by default. Release and pressure reads can visit Q jobs. See bounds below | O(b) statements plus bounded samples, one nullable due time per order |
| Subscribe | Verify token, authorize and fetch one order, expected O(1) Map/Set insert | O(B) per stream and O(W+S) registry entries. Total buffering can reach O(S × B) plus transport buffers |
| Notify | One snapshot per affected watched order, O(B × subscribers) serialization and delivery. All W refresh at least every five seconds while idle | Bounded latest pending snapshot per stream plus transport buffers. No durable SSE log |
| ETA | Constant number of spherical distance calculations | O(1), optional pickup estimate on order |
| Event insertion | Trigger and indexes O(log E + log O + log N + log F) including applicable foreign keys | One immutable history row and fixed index entries |
| History read | Timeline index O(log E + M) plus table lookups up to O(M log E). Support limits M to six | O(M), no growth |
| Delay classification | Eight indexed latest-event probes and offer count O(log E + log F + H) with row lookups up to O(H log F), then constant rules | O(1) facts |
| Admin delays | Up to min(A,200) indexed rows, each with rider and evidence probes. Long individual offer histories dominate | O(min(A,200)) response |
| Rate limiting | Expected O(1) Map with identifier hashing. Overflow hashes the key in O(key bytes) and checks eight counters. Window reset clears the table and array | Up to 10,000 exact counters and 512 KiB of overflow counters per process |
| AI tools | Optional authorization probe and one bounded provider selection with at most one gateway retry. Local tokens linear in question length for fixed classes. One fresh snapshot plus evidence and optional history | Bounded input, tool count and history. No transaction during network wait |

The offline benchmark auditor materializes events, offers, actors and orders for its isolated run. Replay is linear in those rows using maps, plus O(O log O) percentile sorting. Memory is O(E+F+O+R). Event ID orders serialized SQLite writes even when timestamps tie. The auditor assumes complete fixture histories and fixed capacities. Legacy databases and changing capacity schedules require an explicit starting snapshot.

## Limits

SQLite serializes writers. A five-second busy timeout can stall mutation acknowledgments and the dispatch thread. The HTTP thread still performs synchronous reads and startup migrations. The worker limits batch size, but a city-wide dense candidate band still lengthens writes. Rate limits reset on restart. History and expired offers grow until an explicit retention or archival policy is added. SSE reconnect gets current state and can omit intermediate states. Snapshot ETA ignores road routing, queueing at the shop and other delivery stops. Track loop delay, stale queue age, DB and WAL growth, and tail latency before considering new storage or distributed fan-out.

## Concurrent SSE and real deadlines

The memory run uses a fresh server for each case. Only this experiment enables forced garbage collection before taking heap samples. It estimates server heap change at connection divided by subscribers. The final column is total heap change after disconnect relative to the initial process sample. It includes warmed caches, HTTP sockets and GC effects. A negative result means other memory was reclaimed. These short runs cannot prove absence of long-term leaks.

| Streams | Watched orders | Pickup p95 ms | Movement p95 ms | Heap delta bytes / stream | Loop p99 ms | Heap delta after close, bytes |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1 | 3 | 2 | 146,896 | 24.77 | 377,936 |
| 25 | 25 | 1 | 1 | 10,108 | 32.83 | 160,528 |
| 100 | 100 | 3 | 1 | 9,267 | 18.25 | −49,760 |
| 100 | 1 | 7 | 4 | 20,434 | 12.98 | 898,584 |

Every group recorded zero background snapshot reads over the 2.4-second idle interval and zero registered subscriptions after close. The separate regression suite checks repeated connects, backpressure coalescing, keepalive, token expiry, assignment replacement, ownership and local proxy behavior. These latencies use the server's state-change or GPS timestamp and the client's event read time on the same host.

The wall-clock smoke run deliberately ignored the first offer. The client observed rotation 41 ms past the 30-second deadline and stale location 21 ms past the 60-second cutoff. Polling contributes to these offsets. Acceptance at the exact deadline was separately rejected with a controlled SQL clock. The assigned pre-pickup order moved to another rider while the picked-up order stayed with its original rider. One of ten concurrent accepts succeeded. The audit replayed 21 events across two deliveries with one expiry, one reassignment and zero overlaps, overloads, invalid transitions or row mismatches.

## Historical workload measurements · b4164a9

The simulator records the time of the last successful delivery response and includes the last resource sample in observed peaks. These runs used the code at `b4164a9`, one worker, five restaurants, capacity two, five-second rider ping scheduling and 25 order streams in each run. Submission time covers the last READY response. It includes creation, signed payment and restaurant acceptance. All times start after fixture provisioning. The queue peak is sampled about every 250 ms and includes outstanding offers.

| Scenario | Orders / riders | Last READY s | Last delivery s | Offer p95 ms | Accept p95 ms | Sampled peak jobs | Delivered |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Evaluation | 300 / 100 | 119.607 | 122.444 | 4 | 798 | 3 | 300 |
| Dense | 100 / 100 | 11.886 | 14.349 | 3 | 795 | 7 | 100 |
| Distributed across five pickup areas | 100 / 100 | 11.885 | 14.425 | 2 | 779 | 7 | 100 |
| Capacity burst | 30 / 5 | 0.974 | 10.019 | 6,314 | 6,865 | 23 | 30 |

The burst deliberately supplies only ten simultaneous slots. At this revision the worker retried unavailable orders after 1.5 seconds. The end-to-end distribution mixes waiting for capacity, retry scheduling and execution. All four runs completed without a duplicate owner, capacity violation, event inconsistency, row mismatch, HTTP 429 or 5xx. All finished with no pending offer, queued job or active subscription.

### Evaluation details

300 orders were created, paid, accepted by restaurants, marked READY, offered, assigned, picked up and delivered. There were 300 offers and 2,500 location pings. Replay covered 2,400 events. Two riders peaked at one active order and thirteen peaked at two. The other 85 received no assignment. This reflects nearest-first selection in a cluster, with no fairness objective. No orders were left unassigned, expired or reassigned in this scenario. See the separate wall-clock case for those paths.

| Latency in ms | p50 | p95 | p99 | Max |
| --- | ---: | ---: | ---: | ---: |
| READY to first offer | 2 | 4 | 7 | 22 |
| READY to first acceptance | 410 | 798 | 808 | 989 |
| Create order | 4.08 | 10.30 | 152.33 | 442.38 |
| Rider location | 0.89 | 7.03 | 402.39 | 454.91 |
| Health | 1.23 | 3.33 | 34.29 | 322.63 |
| SSE changes during load | 1 | 3 | 4 | 5 |

Offer and acceptance latencies use SQLite event timestamps. Riders poll offers at most 800 ms apart under normal conditions. HTTP timings are client round trips. Load-test SSE times exclude initial frames and use the newer of the order update and last rider observation. This can underestimate a status-only latency if a newer ping intervenes. See the separate subscriber tests for individual changes.

Peak sampled server RSS was 166,608,896 bytes and peak main-thread heap usage was 68,760,824 bytes. Final RSS and heap were 108,265,472 and 35,063,432 bytes. CPU time was 15.49 process seconds. Event-loop delay was 14.98 ms p99 with a 342.62 ms maximum. The main DB was 1,310,720 bytes and the WAL reached 4,223,032 bytes. Logical page growth averaged 3,987 bytes per order, including riders, actors and indexes, excluding WAL. These snapshots are not a retention or provisioning forecast.

The HTTP adapter now avoids allocating 64 KiB for every small request and avoids piping non-streaming responses through a second stream. A two-key cache avoids repeated imports of server signing keys. Location p95 was 82.75 ms in the earlier instrumented run and 7.03 ms in this run, but location p99 remained high. Order creation p95 changed from 10.68 to 10.30 ms. Host contention and pauses vary. These are whole-run observations and do not isolate a single cause. Profile synchronous SQLite waits, WAL checkpoints and garbage collection on the intended host before raising traffic.

## Pre-deployment hardening · method and cost changes

### What each measurement includes

- The submission clock starts after actor creation and ends at the last READY acknowledgment. Completion ends at the last DELIVERED response. Neither includes post-run audit time.
- READY to first offer uses the recorded FOOD_READY and first OFFER_CREATED timestamps. It includes wake-up, waiting for eligible slots, retry scheduling, lock waits and selection. SQLite records timestamps during statements, before the commit returns.
- First offer to acceptance uses the first RIDER_ASSIGNED event. It includes network round trips, the rider's nominal 800 ms poll cycle, acceptance processing and any expired offers before success. READY to acceptance includes both intervals. Percentiles cannot be added or subtracted to recover a third percentile.
- The worker timer covers a nonempty drain from offline discovery through the final batch, including database waits. Its unit is a batch. It excludes time before the worker starts and time spent waiting for rider action. It is elapsed wall time, not pure CPU.
- The capacity fixture deliberately queues one job behind a single occupied slot. READY to delivery of the preceding order measures slot unavailability. That delivery timestamp to the waiting order's first offer isolates release response. The two timestamps come from different rows on the same SQLite clock. The general burst fixture has several riders and does not identify a single causal release for each order.
- HTTP latency runs from client request start to response body consumption. The benchmark polls health and resources approximately every 250 ms, so peaks can be missed. RSS covers the server process including workers. Heap is the main isolate only. Event-loop delay samples use 10 ms resolution. Percentiles use nearest rank. For ten releases p95 and p99 both equal the maximum.

### Added costs and safeguards

**Surge and release.** The worker checks up to 128 unreserved jobs across the queue, including sleeping retries. The result is bounded but finding eligible rows can examine all Q indexed queue entries and probe the pending index per row, up to O(Q log F). A release can incur the same scan. There is no order-history scan. A shop with at least three waiting orders gets a normal-radius supply estimate once per batch. For up to b shops this adds O(b × (log N + K × (log A + log F + L))) work. Estimates can overlap across shops and become stale. They only choose the radius. The transaction still checks freshness, exact geometry, remaining capacity and pending offers. A large fragmented backlog can hide pressure beyond the sample or delay unrelated jobs until their normal retry.

**Grouping.** Up to 24 current commitments are sampled once, with indexed joins for reservations. Up to b=12 candidates can be reordered within the batch. Worst-case matching is O(24 × b²) time and O(24+b) working space. This does not replace the K-candidate ranking query. The drop constraint uses a conservative coordinate disk and a 30-second readiness gap. Grouping cannot force a pair if a closer available rider wins. Existing active assignments are never moved. The two routes retain independent status transitions and ETA estimates.

**Writer and tracking.** The HTTP thread transfers each mutation or intact SQL batch to a dedicated API writer. Structured cloning adds linear time and transient space in the message payload. A maximum of 1,024 outstanding messages bounds pending callbacks. Queue saturation returns 503. An interrupted writer fails pending requests and shuts the service down for restart. Check the order before retrying because a lost response may follow a commit. Dispatch uses a separate SQLite connection. The writer still serializes with dispatch. WAL mode, automatic checkpointing, the five-second busy timeout and synchronization settings are unchanged. Updates include B-tree maintenance, trigger inserts, WAL growth and checkpoint costs. Single-chunk pings read the prior timestamp within the write and signal only an offline-to-online transition. Read-side SSE fan-out and JSON work can still pause HTTP.

**Limiter.** The first 10,000 keys per minute have exact counters. Excess keys use eight rows of 32,768 unsigned 16-bit counters. Only cells at the minimum are incremented. Saturation can overestimate a key's traffic, particularly during high churn. Existing quotas are never evicted in the middle of the window. An authenticated per-peer ceiling supplements per-actor checks. Public provisioning, signed receipts and support have distinct quota keys. Forwarded addresses are ignored. A shared proxy can still hit its own limit.

### Controlled comparisons

| Experiment | Before | After |
| --- | ---: | ---: |
| One rider, ten releases, delivery to offer p50 / p95 | 1,430 / 1,511 ms | 1 / 3 ms |
| Eight deliberate 120 ms write locks, max concurrent health read | 131.93 ms | 1.10 ms |
| Same lock experiment, max HTTP event-loop delay | 152.44 ms | 11.53 ms |
| Same lock experiment, max GPS acknowledgment | 151.96 ms | 149.06 ms |
| Dense 100 orders over 12 s, 300 pings, client GPS p99 | 20.68 ms | 7.29 ms |
| Same dense run, max event-loop delay | 40.60 ms | 17.66 ms |
| Same dense run, first-offer p95 | 3 ms | 4 ms |

The release experiment compares the original retry policy with the worker hint before moving writes. The lock and dense experiments used the same dispatch changes on both sides, before and after moving writes. The deliberate lock held a second connection in BEGIN IMMEDIATE while the client pinged and started a health request 20 ms later. A write must still wait. The dense run measured maximum BEGIN, COMMIT and GPS statement durations of 1.27, 5.60 and 7.99 ms before the move and 1.16, 3.38 and 5.70 ms after. These durations combine several SQLite costs. They cannot establish the separate contributions of contention, disk sync or automatic checkpoints.

For a grouping comparison, the 6dac004 and revised drain functions each processed 50 in-memory batches of six interleaved jobs after five warmups. Three capacity-two riders at distinct locations were all in the normal radius. The drop offsets were 0.010, 0.040, 0.070, 0.011, 0.041 and 0.071 degrees latitude. The earlier version formed zero close pairs and the revised version formed 150. Batch p95 increased from 0.62 to 0.72 ms. This intentionally favorable geometry is separate from the three-worker HTTP restart fixture in `npm run benchmark:routes`.

### Final verification · 01e9fe5

Both the fresh 6dac004 baseline and the final build ran on macOS arm64, Node 24.24.0 with isolated WAL databases. The same client paced 300 orders across 120 seconds, five shops, 100 moving riders, capacity two, nominal five-second GPS intervals, one dispatch worker and 25 SSE subscriptions. The final service also runs one dedicated API writer. Each build ran once for this comparison. Host load and storage pauses vary. Neither run establishes sustained production throughput.

| Metric | 6dac004 | 01e9fe5 |
| --- | ---: | ---: |
| Tests passed | 75 | 90 |
| Delivered / events audited | 300 / 2,400 | 300 / 2,400 |
| Duplicate owners / capacity violations | 0 / 0 | 0 / 0 |
| Last READY / last delivery, seconds | 119.607 / 122.426 | 119.616 / 122.428 |
| READY to first offer p50 / p95 / p99, ms | 1 / 6 / 23 | 1 / 7 / 7 |
| READY to acceptance p50 / p95 / p99, ms | 412 / 800 / 814 | 413 / 802 / 808 |
| Location round trip p95 / p99, ms | 16.31 / 91.26 | 5.69 / 9.09 |
| SSE changes p95, ms | 4 | 6 |
| HTTP loop p99 / max, ms | 15.56 / 365.43 | 11.60 / 20.15 |
| Peak RSS / main heap, bytes | 108,085,248 / 42,617,696 | 161,005,568 / 44,584,776 |
| Final DB / peak WAL, bytes | 1,277,952 / 4,198,312 | 1,327,104 / 4,676,232 |
| 429 / 5xx responses | 0 / 0 | 0 / 0 |

The first offer to acceptance p50/p95/p99 was 412/797/803 ms. This is largely on the rider polling timescale. The 300 active worker batches took 934 ms in total, averaging 3.11 ms with a 30 ms maximum. The worker timer includes commit while the first-offer timestamp precedes commit. There were 300 samples each for creation and dispatch intervals, 2,500 for GPS, 162 SSE changes and 491 health requests. Creation and health p95 were 6.59 and 0.97 ms. The previous harness did not retain a separate first-offer-to-acceptance distribution.

Every scenario used signed mock receipts. Final evaluation had 300 successful payments, restaurant acceptances, offers, assignments, pickups and deliveries. Sixteen riders were used, four peaking at one and twelve at two. No expired or reassigned offers were needed in that run. Peak sampled queued was two. There were no invalid transitions, final row mismatches, outstanding jobs, pending offers, unreleased rider slots or active subscriptions. Foreign-key and SQLite quick checks passed. The final DB started at 4,096 bytes with a 119,512-byte WAL. Logical page growth averaged 4,041 bytes per order including fixture data. This short measurement cannot establish a hard WAL bound under long readers.

The 1,801 measured API transaction starts and commits reached maxima of 9.94 and 13.15 ms. The 2,500 SQLite GPS calls reached 14.24 ms maximum. These are worker-side statement durations and exclude message queue time. The extra thread and message copies consume resources. Peak RSS increased by roughly 50 MiB across these two runs. The precise change attributable to the thread is unknown. Keep monitoring memory on the actual host.

| Additional final scenario | Delivered | READY to offer p95 | First offer to acceptance p95 | READY to acceptance p95 | Peak sampled jobs |
| --- | ---: | ---: | ---: | ---: | ---: |
| Five riders, 30 orders in 1 second | 30 | 5,841 ms | 818 ms | 6,638 ms | 23 |
| Dense, 100 orders in 12 seconds | 100 | 6 ms | 785 ms | 789 ms | 7 |
| Five areas, 100 orders in 12 seconds | 100 | 7 ms | 760 ms | 762 ms | 7 |

Each row uses one timing sample per delivery. The burst made 187 job attempts in 56 active drains lasting 165 ms combined. Ten slots served 30 orders with a simulated two-second delivery delay plus rider polling. The 5.841-second p95 includes capacity waiting and retries. In the separate ten-release fixture slot unavailability p95 was 86 ms and release-to-offer p95 was 4 ms.

The restart fixture with three workers delivered six orders and audited 48 events. All six offers searched the expanded radius, two went beyond 5 km and none exceeded 8 km. Three pairs had an extra straight-line leg of 111.19 m each, about 25 seconds at the ETA assumptions. Visiting the nearer drop first added zero straight-line distance to the farther drop on these collinear routes. Actual delivery time and road detours were not measured. READY-to-offer p95 was 132 ms including worker startup.

The wall-clock smoke test observed rotation 78 ms after expiry and stale tracking 50 ms after the offline cutoff, with one valid reassignment. The held-lock repeat showed a 1.03 ms maximum health response. All SSE groups closed with zero subscriptions. Movement p95 was 9 ms for 100 distinct orders and 3 ms for 100 subscribers sharing one order. The 50,000-delivery in-memory fixture returned 0.25 ms dispatch p95 with 100 nearby riders.
