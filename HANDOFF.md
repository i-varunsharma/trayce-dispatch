# Trayce handoff

Current baseline is a portable Node.js 24 JavaScript backend with a SQLite queue, a separate worker thread, SSE and local intent classification. No external packages or paid model APIs are required. Local configuration, data, previous cloud project IDs and build outputs are deliberately excluded.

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
