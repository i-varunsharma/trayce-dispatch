# Railway release checklist

Use a single long-running Node 24 service with one persistent volume. The repository contains a start script and an engine constraint. No Docker image, build-time database, separate worker service or frontend is needed. Local verification does not exercise Railway.

## Before publication

- [ ] Complete independent review of the revision, CI configuration and any linked branch deployment triggers. Confirm owner and branch. Check the full history for private material before publication.
- [ ] Run `npm run verify` with Node 24. Inspect the audit output and tail latencies. Check the [performance report](PERFORMANCE.md) for the scope of the measurements.
- [ ] Confirm authorization to publish and deploy, provider quotas and the expected service and storage costs. Keep all test credentials private.

- [ ] Set Root Directory in the Vercel project to `frontend`. The folder was called `dashboard` until pull request #4, which is merged. With the old value every build fails with "The specified Root Directory "dashboard" does not exist", and the hosted page stays at its last good build. See [what runs where](../README.md#what-runs-where).
- [ ] Before merging, open the Vercel preview of the pull request and check that the new page and its login form load.
- [ ] Use a preview for reading only. Every Vercel deployment, previews included, talks to the production backend named in `frontend/vercel.json`. That backend has had accounts since 2 January 2027, so a sign-up or an order on a preview is stored in production.
- [ ] Deploy the backend before the dashboard, or together, when the page needs something new from the API.
- [ ] Check that CI is green before merging. Railway deploys `main` without waiting for it, unless "Wait for CI" is turned on.

## Service configuration

1. Select the repository root, Node 24, one replica, always running, start command `npm start`. Use the host-provided PORT, HOST=0.0.0.0 and health path `/health`. Start with QUEUE_WORKERS=1. The service starts an API writer thread and the dispatch worker automatically. Explicit HOST takes precedence. Without it the presence of a nonempty RAILWAY_PROJECT_ID, RAILWAY_SERVICE_ID or RAILWAY_ENVIRONMENT_ID enables 0.0.0.0. Otherwise even a supplied PORT stays on loopback. Port 0 is for isolated tests. See [Railway variables](https://docs.railway.com/variables/reference).
2. Mount a persistent volume at `/data` and set DB_FILE=/data/trayce.sqlite. Verify write access to the whole directory for the DB, WAL and shared-memory files. The volume must be mounted at startup. Startup applies migrations before serving requests. Leave build and pre-deploy steps free of database writes. See [Railway volumes](https://docs.railway.com/volumes).
3. Generate JWT_SECRET privately with at least 32 random characters. Supply the exact evaluator WEBHOOK_SECRET separately. The server rejects missing or identical keys. Do not run local setup in deployment or upload a laptop environment file. EVAL_ENABLED=true is for synthetic evaluation only. The factory dispenses working actor credentials. TEST_PAYMENTS_ENABLED=true lets customers with a login check out with a test payment. Without it the website takes no orders. Neither setting switches the other.
4. Configure RADIUS_M=5000 and SURGE_RADIUS_M=8000. Keep documented delay defaults unless operations requests changes. GEMINI_API_KEY is optional. GEMINI_MODEL defaults to gemini-3.5-flash-lite. GEMINI_TIMEOUT_MS defaults to 4000. Verify model entitlement and quota before enabling it. Keep all three credentials in the private environment.
5. Configure an unbuffered path for event streams with idle timeouts above 15 seconds. Pass Authorization and X-Signature through unchanged and preserve raw payment bytes. A shared reverse proxy can concentrate public rate limits. Forwarded IP headers do not change the quota.

6. Accounts need no extra setting. The `accounts` and `sessions` tables are created at startup in the same DB file. Create the first admin once, from a shell on the service, with `npm run admin -- you@example.com`. Then add restaurants and riders on the website. Each restaurant then logs in and adds its dishes. Website orders need TEST_PAYMENTS_ENABLED=true. Login cookies are marked Secure when the proxy sends `X-Forwarded-Proto: https`.

## Operational checks after authorized deployment

- [ ] Confirm the runtime version, volume mount and public HTTPS URL. Check /health, /docs and /openapi.json without credentials. Readiness returns 503 for an unavailable API writer, inaccessible DB, no successful worker heartbeat within ten seconds or a dispatch job overdue by more than 30 seconds. New processes can briefly report 503 during startup. A pending reservation is counted in queued until assignment. See [Railway health checks](https://docs.railway.com/deployments/healthchecks).
- [ ] Run the synthetic actor and signed payment flow with a fresh idempotency key. Exercise duplicate payments and an unauthorized order read. Verify rider movement, heartbeat, reconnect and terminal closure through the actual public proxy. Verify a 30-second expired offer is rejected.
- [ ] Verify a support request returns source=gemini with a genuine key, then check fallback without it. Confirm unknown causes remain unconfirmed. Never log authorization headers or signed bodies.
- [ ] Restart and confirm a committed order, its history and outstanding work survive. Monitor oldest due work, worker retries, CPU, memory, 429s, 5xx, SSE disconnects and disk growth. Keep local and hosted results separate.
- [ ] Before future upgrades, take a consistent snapshot with an SQLite backup tool or quiesce the service and copy a cleanly closed DB. Test restoration in isolation with integrity and foreign-key checks. A live WAL database may contain commits outside the main file. If migration or readiness fails, stop new traffic, preserve the failed volume and restore a tested compatible revision and snapshot. Reconcile any later payments and orders before resuming.
- [ ] After evaluation, disable test provisioning, rotate test secrets and handle retained synthetic data according to an agreed retention policy.
