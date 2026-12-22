# Launch checklist

Run these checks before using the competition link. This build runs one long-lived Node.js service with its own background thread. No separate web frontend is required.

## Before a push

- [ ] Check the remote owner and branch. Inspect any auto-deployment rules first.
- [ ] Review the staging area with git diff --cached --stat and git diff --cached. Keep secrets and generated databases out of Git. A public GitHub repository can expose every committed revision.
- [ ] Confirm local tests and a fresh demo. Understand which changes came from the starter and which changes you made.
- [ ] For a previously initialized repo, reconcile the existing README and ignore patterns before staging. Do not replace someone else's files.

## Railway plan

- [ ] Check resource costs and which GitHub branch triggers deployment. A connected account alone tells you nothing about this project's deployment status.
- [ ] Choose a single always-running service with Node 24 and npm start. Set HOST to 0.0.0.0 and use the PORT provided by Railway. Configure /health as the health check.
- [ ] Mount a persistent volume at /data, and set DB_FILE to /data/trayce.sqlite. Keep one service replica for this SQLite design. Start with one worker.
- [ ] Use a fresh random JWT_SECRET with at least 32 characters. Configure WEBHOOK_SECRET privately with the evaluator's exact test value from the brief. Use EVAL_ENABLED=true only in the synthetic evaluation environment. Do not copy the local .env to a public repository.
- [ ] Verify /health and /docs from a signed-out browser. Test actor provisioning and the entire order lifecycle through the public URL. Confirm that SSE events arrive through the hosting proxy and that a restart retains orders. Recheck the 30-second expiry with wall-clock time.
- [ ] Record measured performance separately for local and hosted tests. Check whether the evaluator accepts a small intent classifier with function calls for the AI requirement.
- [ ] After evaluation, turn off test provisioning, rotate test credentials and remove synthetic data appropriately.

References: [Railway networking](https://docs.railway.com/networking/troubleshooting/application-failed-to-respond), [persistent volumes](https://docs.railway.com/volumes), [GitHub triggers](https://docs.railway.com/deployments/github-autodeploys).
