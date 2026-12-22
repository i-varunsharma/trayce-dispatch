# Two tools in one VS Code checkout

Open the cloned repository root in VS Code. Use one writer at a time. Run the setup from the repository root. The prompts below are independent of any past conversation.

## 1. Codex · first local run

Read AGENTS.md, HANDOFF.md, README.md and package.json. Confirm the current folder, git remote, branch and file status. If the repo has existing work, preserve it. Verify Node 24 and ignore rules for .env and data before running anything. Do not print any secret or token. Check that the demo targets only localhost. Run npm run setup and npm test. Start npm start in a separate terminal and run npm run demo. Report exact results and the docs URL. No code edits, account changes, commit, push or deployment. Explain just the first module in simple Hinglish. Trace GET /health from Node to SQLite. Ask me one question and wait for my answer before moving on.

## 2. Claude Code · independent review

Read AGENTS.md and HANDOFF.md. Review only, no writes, no deployments and no external service actions. Check git status, including new untracked files. Inspect worker/dispatch.js, local/db.js, drizzle/0001_tables.sql and tests/dispatch.test.js. Trace two simultaneous accept requests and an acceptance at the exact deadline. Give up to three concrete issues with file locations, a reproduction, severity and a regression test. Separate confirmed problems from suggestions. If nothing fails, say so. Never read secret values.

## 3. Codex · one fix

Reproduce the first confirmed issue below in a focused test. Show the failure. Tell me in simple Hinglish what invariant broke and give me one hint. Once I answer, make the smallest fix, rerun the focused and full tests and update HANDOFF.md. Do not push or deploy. Issue follows here.

## 4. If one tool approaches its limit

Stop edits and leave a short checkpoint in HANDOFF.md with the task, relevant files, tests that actually ran, one unresolved item and the next command. Exclude secrets. Do not commit or push.

## 5. Other tool · resume

Read HANDOFF.md and inspect git status, git diff, git diff --cached and relevant untracked files. Check whether another process is running. Preserve all local changes. Tell me what is already done and continue only the next local task. No push or deploy.

## 6. Claude Code · deployment planning after review

Use the connected GitHub and Railway tools in read-only mode if available. Confirm the repository owner, visibility, branch, service, existing deployment triggers, volume and runtime. Do not reveal environment values. Compare them against docs/LAUNCH.md. Explain required changes, possible costs, public exposure and rollback in simple language. Do not create, modify, deploy or push anything yet. Vercel is optional if a frontend is added.
