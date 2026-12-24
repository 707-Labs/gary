# CLAUDE.md

Gary is a single Bun process that polls Linear every 60s, classifies tickets
assigned to him, opens PRs against the matching `707-Labs` repository
(team key → repo via `GARY_REPO_MAP`), and self-fixes CI failures. Source
of truth is Linear + GitHub; SQLite (`~/.gary/state/gary.db`) is operational
state, canonical action ownership, delivery receipts and closed trial records.
Preserve it and the separate spend ledger; deleting or rebuilding them loses safety and billing history.

See `GARY_SPEC.md` for the full architecture and `voice.md` for personality.

## Commands

```sh
bun run start        # run gary locally (will act on real tickets — see "don't do")
bun run dev          # watch mode
bun run typecheck    # tsc --noEmit
bun test             # all unit tests
bun run deploy       # local: clean tree → install → typecheck → test → render plist with HEAD pin → restart launchd
bun run logs         # tail gary's stdout log
```

Probe scripts have different effects. Some below perform paid inference or real writes;
inspect the specific script and its authorized scope before running it:

```sh
bun run scripts/probe-linear.ts          # verify Linear auth + list assignments
bun run scripts/probe-github.ts          # verify App auth + list own PRs
bun run scripts/probe-github-raw.ts      # diagnostic; raw fetch with installation token
bun run scripts/probe-classifier.ts      # classifier on fixture tickets (no Linear writes; paid, unledgered OpenRouter calls)
bun run scripts/probe-agent-loop.ts      # agent loop in temp workspace (paid, unledgered OpenRouter calls)
bun run scripts/probe-loop-tick.ts       # ONE real tick — will post comments / open PRs
bun run scripts/probe-ticket-details.ts  # print descriptions of Gary's current assignments
bun run scripts/probe-relations.ts       # print blocks/related relations + derived blockers per assignment
bun run scripts/probe-cloudflare.ts      # verify CF observability auth + recent errors
bun run scripts/probe-d1.ts              # verify D1 read auth + SELECT-only clamp
```

`scripts/rewrite-pr-style.ts`, `probe-reviewer.ts`, `probe-cache.ts` and
`probe-openrouter.ts` also make paid OpenRouter calls outside the spend ledger.

## Architecture (one-liner)

`src/index.ts → src/loop.ts (every 60s) → derive state per ticket → pickActionForTicket → dispatch handler`. Handlers in `src/handlers/{classifier,code,ci-failure,pr-review,pickup,answer,bounce}.ts`. Coding handlers run an agent loop (`src/agent/loop.ts`) with tools (`src/agent/tools.ts`) bound to an `Executor` (`src/executors/`). The loop also pulls @mentioned tickets via `linear.fetchMentionedIssues` when an allowlist is configured — see `src/mention.ts` for the pickup/answer trigger detection.

## Reviewer pass

After the primary agent finishes and `bun run check` passes, a fresh
reviewer agent (same OpenRouter model as the primary since the
subscription providers were retired, so its blind spots are correlated;
`GARY_REVIEWER_PROVIDER_ORDER` defaults to `openrouter`) reviews the
diff before push. It has read+run+submit_review tools — it can verify
claims by running tests/queries/fetches but cannot edit code. All of them
work on a checkout of the commit that will be pushed, not on the agent's files.

The reviewer's mandate is narrow: it can only block on bug-class
findings (wrong code path, unverified claim, half-wired feature,
harmful commit message or author, untested changed logic). Style and
refactor opinions go in advisory_notes, never findings.

On changes_needed, the primary re-enters its loop with the findings
as the new task. After `GARY_REVIEW_MAX_ROUNDS` (default 3) rejected
rounds, the ticket is escalated via review_rejected.

On reviewer crash/timeout, retry once within the shared execution deadline.
If both attempts fail, escalate as `review_failed` with failure class
`review_unavailable`, preserve the work, and require human review before
publication. A failed review supplies no verdict and must not synthesize
code findings or trigger another fixup. Record both failed attempts in
`review_passes` and mark the round escalated. Only an actual approval allows
publication; calibration is via the `review_passes` table.

Files: `src/review/{precheck.ts, tools.ts, prompts.ts, runner.ts}`,
`src/state/review-queries.ts`. Wired in `src/handlers/code.ts` after
`ensurePostFinishCheckPasses`, on the commit that passed.

## Key files

- `voice.md` — Gary's personality. Loaded verbatim into every system prompt. Update this, not individual prompts.
- `src/handlers/code.ts` — has `PR_BODY_TASK_INSTRUCTIONS` and `PR_TITLE_TASK_INSTRUCTIONS` constants for PR style. Format is Claude-Code structural with Gary's voice.
- `src/state-fingerprint.ts` — hashes derived state for idempotence; `(issueId, fingerprint, actionType)` keys the action cache.
- `src/priority.ts` — action priority logic, mirrors GARY_SPEC.md §6.
- `~/.gary/secrets/gary-707-labs.pem` — GitHub App private key (NOT in repo, gitignored).

## Environment

`.env` required keys: `LINEAR_API_KEY`, `GARY_LINEAR_USER_ID`, `LINEAR_TEAM_ID`, `LINEAR_IN_PROGRESS_STATE_ID`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH` (or inline `GITHUB_APP_PRIVATE_KEY`), `GITHUB_APP_INSTALLATION_ID`, `OPENROUTER_API_KEY` (defaults to `https://openrouter.ai/api` + `deepseek/deepseek-v4.1-flash`; the only provider, pinned in `src/model-route.ts`), `GARY_REPO_MAP`. The Z.ai GLM and Kimi for Coding subscription routes were retired 2026-11-18; leftover `Z_AI_*` / `KIMI_*` / `DEEPSEEK_*` variables are ignored with a warning. Optional: `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` to enable Workers Observability tools (`query_cloudflare_logs`, `list_cloudflare_invocations`) inside the agent loop. `GARY_ALLOWLISTED_MENTION_USER_IDS` (comma-separated Linear user ids) opts into the @mention pipeline — empty (default) disables it. Reviewer pass env vars (all optional): `GARY_REVIEWER_PROVIDER_ORDER`, `GARY_REVIEW_MAX_ROUNDS`, `GARY_REVIEW_ITERATION_CAP`, `GARY_REVIEW_TIMEOUT_MS`. See `.env.example`.

`src/config.ts` exposes per-subsystem loaders (`loadLinearConfig`, `loadGitHubConfig`, `loadCloudflareConfig`, etc.) so probes can load only what they need. `loadCloudflareConfig` returns `null` when the token isn't set — Gary runs fine without it, just without log access.

## Gotchas

- **Two repositories per ticket**: `~/.gary/repos/host-only/<repo>.git` is the host's bare clone, where squash, rebase and push happen and the only place a GitHub token is used. Never mount it in a container. `~/.gary/workspaces/<ticket>` is a standalone clone the container can write, so nothing in it is trusted, `.git` included. Commits cross only through `captureCommit` in `src/git.ts`, which copies object files and nothing else; pass the id it returns on. The bare clone keeps branches at `refs/heads/*`, so the base is `main`, not `origin/main`.
- **Workspaces are never reused**: every run deletes the workspace and starts from the host clone, so unpushed work from a failed run is dropped. Call `releaseWorkspace` before `createWorktree`: it removes containers a crashed run left on that path, and needs Docker to be up when `GARY_EXECUTOR=docker`.
- **A new PR has one commit**: `squashReviewed` turns the agent's tree into a single commit before it is checked and reviewed, because history can hide things the reviewed diff does not show. The host writes that commit even when the agent made only one: it is in Gary's name, its message is the agent's commit titles and nothing else, and `[skip ci]` loses its brackets. The canary's strict mode publishes the checked commit unchanged. Either way the reviewer is shown the author and full message of what is published (`getCommitLog`), ahead of the diff.
- **Linear duplicate attachments**: Linear auto-detects `[TICKET]` in PR bodies and creates an attachment. Our manual `addPrAttachment` then 409s. The handler swallows duplicate errors — see `src/handlers/code.ts`.
- **bun:sqlite strict mode**: parameters are passed without `$` prefix: `query.run({ key: value })`, not `{ $key: value }`. SQL still uses `$key` style.
- **Gary's pushes run no Git hooks.** mulligan-labs has a pre-push hook that runs `bun run check`, but it lives in the workspace, so the host does not run it. `code.ts` runs the same command in a container after the agent finishes, on a clean checkout of the commit (see below); if it fails, a fix-up agent loop (15 iter cap) gets the failure output as a new task and tries to recover. If it still fails, Gary escalates with a tail of the check output. See `ensurePostFinishCheckPasses` in `src/handlers/code.ts`. Follow-up pushes (`ci-failure.ts`, `pr-review.ts`) run no check of their own; GitHub CI is their gate.
- **No host Git in a workspace**: once `createWorktree` or `checkOutCommit` has handed a directory to a container, `gitRun`/`gitMust` throw `host_git_in_container_workspace` there (`src/host-git.ts`). Git follows HEAD, other refs, `commondir`, `alternates` and more to wherever they point. To inspect the agent's work, run Git in its container and treat the output as a claim, or call `captureCommit` and look at the host clone.
- **What is checked and reviewed is what is pushed** (`src/candidate.ts`). `checkWork` in `code.ts` captures the agent's last commit, squashes it, rebases it onto fresh main (`rebaseOntoFreshBase`), and checks out that exact commit next to the workspace, in `<ticket>.source`. Nothing ever runs there; the reviewer's read and search tools use it, and the list tool reads the commit itself. Neither skips ignored, hidden or committed `node_modules` files, so a commit cannot hide its own. Files there hold the commit's bytes: its `.gitattributes` convert nothing, and a commit that sets `working-tree-encoding` is refused, because other checkouts would turn the reviewed text into something else. Dependencies are installed offline from the commit's lockfile and copied to `<ticket>.deps` before any project code runs; the install ignores the repository's `bunfig.toml`, which can name code to run. Commands run in `<ticket>.run`, which is made equal to those two before each one, so nothing a command writes is there for the next. Nothing changes the commit after that. If the rebase conflicts, or the check fails only on the new main, the un-rebased commit is checked, reviewed and pushed instead. Never check or review the agent's own workspace.
- **Uncommitted work fails the check**: files the agent changed or created but did not commit (`.gitignore` applies) start a fix-up that lists them, and `check_failed` if they are still there afterwards. In strict mode they stop the run. Follow-ups (`ci-failure.ts`, `pr-review.ts`) push the last commit without looking for them.
- **A push does not replace commits that arrive during the run**: `pushBranch` needs `expectedRemote`, the commit the branch was at when the run started. If it moved, nothing is pushed, `BranchMovedError` is thrown and Gary says so on the ticket. Follow-ups push with `pushFollowUp`, which also refuses a commit that does not build on that start (`HistoryRewrittenError`): an amend, rebase or reset would drop commits while the remote has not moved. A new coding run still replaces what was on the branch before it started, other people's commits included; that is how a ticket is picked back up. It also happens when a ticket's row in `prs` is lost, because that is the only way Gary knows about his open PR: wiping the database does it, and so does a PR with the same number in another repository (`prs.github_id` holds the per-repository number).
- **Stale PR nudging** is priority 7 in `src/priority.ts`. Fires when an open, non-draft PR has CI green, no pending review comments, and has been open longer than `STALE_PR_HOURS` (default 72). The `openedAt` timestamp is carried on `DerivedPrState` but deliberately NOT included in `fingerprintDerivedState`'s canonical — it's constant per PR, so adding it would only bloat the hash. Idempotence comes from the action cache: once Gary nudges, the fingerprint stays stable until something material changes (new commit, CI flip, new comment, new Linear comment), so he won't re-nudge.
- **GitHub App create form drops permissions**: the create wizard often saves an App with no permissions even when you set them. Set them again on the live Permissions page after creation, then accept the new permissions on the installation.
- **voice.md is cached at module init** (`src/agent/prompts.ts`). Restart Gary to pick up changes.
- **Action cache filters by `success = 1`**. Failed actions don't block retry, so a deterministically-broken handler will loop until the circuit breaker (5 attempts in 6h) fires.
- **`Executor` interface uses `run`** rather than the spec's name for the method that runs shell commands. Diverges from the spec to dodge a security-scan false positive on a common substring.
- **Cloudflare observability is opt-in**: tools only register if `CLOUDFLARE_API_TOKEN` is set. The Workers Logs API only returns data for workers that have `observability.logs.enabled` in their wrangler config. Mulligan-labs workers all have it on with `upload_source_maps: true`, so stack traces come back de-minified.
- **Project context auto-load**: coding handlers load CLAUDE.md / AGENTS.md and bounded skill indexes from `.agents/skills` and `.claude/skills`. Duplicate names keep their source paths. The agent reads applicable bodies through its admitted tools; see `docs/project-skill-discovery.md`.
- **Comment-based fingerprints excise non-human writes**: `humanInputSignature` (Linear) hashes non-Gary comment ids; `prCommentSignature` (GitHub) hashes only `User`-typed comments — bots are filtered entirely (Gary, linear[bot] linkbacks, dependabot, etc.). Without this, ANSWER and PR-review tickets would loop because Gary's own response bumps `updatedAt` / adds a comment and shifts the cache. PR review responses are also tracked in `pr_comment_responses` so the signature returns "empty" once Gary has answered every pending human comment. See `src/state-fingerprint.ts`.
- **Revisit marks gate `revisit_code`**: `ticket_revisit_marks` stores the `humanInputSignature` Gary acted on when `start_coding` ran; `revisit_code` only fires when the current signature differs. Pre-feature tickets without a mark stay dormant by design — back-filling the mark to "current" would silently drop comments Gary missed. See `src/state/queries.ts:getRevisitMark`.
- **GitHub App viewer login has the `[bot]` suffix**: `getViewer()` for App auth returns `${slug}[bot]` (e.g. `gary-707-labs[bot]`), not the bare slug — that matches the login GitHub attaches to comments authored via the installation token. The bare slug looped pr-review on the first deploy.
- **LLM provider chain (OpenRouter only)**: `GLMClient` owns a `ProviderChain` (`src/providers.ts`), which is generic over providers but holds only OpenRouter since the Z.ai and Kimi subscriptions were retired (2026-11-18). On a 429 it arms the provider's gate; OpenRouter's `parse429` is always null (no documented reset in the body), so the gate uses `defaultBackoffMs` (60s default). `loadGLMChain()` is unledgered and only for operator probe scripts: calls through it are paid. `AllProvidersExhaustedError` only fires when every provider is armed; the tick catches it, emits `rate_limit_skip`, records the action as a non-bouncing failure so it retries with the same fingerprint when a provider clears. Tests live in `test/glm-fallback.test.ts` + `test/providers.test.ts`.
- **Blocked tickets hold instead of coding**: `start_coding` is gated on Linear "blocked by" relations (`inverseRelations` with `type: "blocks"` in the issue fetch). An open blocker (state not completed/canceled — unknown/inaccessible counts as open, fail closed) swaps the emitted action to `wait_for_blocker`, which posts one hold comment (voice.md example 18) and goes dormant. Blocker state is deliberately NOT in `fingerprintDerivedState` — adding a canonical field would shift every existing fingerprint and dump the action cache. `wait_for_blocker` is also excluded from `countActionsSince` so humans discussing a blocked ticket can't trip the circuit breaker. Only `start_coding` is gated: classify/answer/bounce and all existing-PR actions proceed regardless of blockers.
- **Beads awareness is detection-based**: `loadProjectContext` sets `hasBeads` when the workspace has a `.beads/` directory (mulligan-labs repos do), and `formatProjectContext` injects a read-only note — agents may read `.beads/issues.jsonl` for context but must never mutate beads state or commit changes under `.beads/`. Linear stays the ticket source of truth; a Gary↔beads state seam remains a §16-style non-goal.
- **Scope=L no longer auto-bounces** — removed in `4a5dac1` ("defaults to ambition", voice.md). `decideClassifyOutcome` only enforces the confidence floor; scope is still recorded. The backstop for oversized tickets is now in `code.ts`: a loop that hits iteration_cap/timeout with no commits escalates to the reporter (ERT-1648 burned 617k input tokens this way pre-removal; ERT-2353 hit the same cap 2026-08-15 and escalated cleanly). If L tickets start burning caps routinely, revisit — the removal traded token waste for ambition deliberately.
- **Reassigning a concluded ticket to Gary reopens it**: `terminal_state` (bounced/escalated) blocks dispatch, but the tick's per-issue loop calls `reopenTicket` if it sees a terminal-state ticket back in `fetchAssignedIssues` — that means a human reassigned it. `terminal_state` is cleared; for `bounced` tickets the classification is also cleared so the classifier re-runs with the new context. The action cache (`success=1` fingerprint match) blocks identical retries, so a no-context-change reassign is a no-op.
- **Reviewer agent's task arg is large**: includes the commit and its diff (the first 30,000 characters), run-log of every primary command, pre-check findings, and previous-round findings. Cache breakpoints land on the system prompt, tool list, and last user message — re-runs are cheap. A longer diff is split into parts that the reviewer gets with `read_diff`, and `submit_review` refuses an approval until every part was sent in an earlier turn. A diff it cannot get through within `GARY_REVIEW_ITERATION_CAP` ends as `review_failed`, with nothing published.
- **Run-log is captured but stdout is not**: `RunLogEntry` records command + exit + ts. The reviewer reasons about *whether* the primary ran a thing, not what it returned. Empty run-log on a non-trivial diff is a strong unverified-claim signal — reflected in the reviewer task render.

## Voice

- Update `voice.md`, not individual prompts. The prompts compose voice + task instructions + context.
- PR style: `## Summary` + `## Test plan` checklist + `closes [TICKET]` + parenthetical "i'm gary" honesty line + `🤖 Generated by [gary-707-labs]` footer. Title is conventional commits with `(TICKET)` suffix. Examples in `voice.md` examples 5/6.
- For ANSWER tickets, the classifier-time comment IS the answer (per voice.md example 3). The `write_answer` handler does a deeper read-only investigation pass and posts a follow-up. The agent has Linear admin tools (`unassign_self`, `set_ticket_state`, `update_ticket_description`) for follow-up requests like "drop to backlog and add a summary" — without these the model would fabricate compliance.

## Long-loop hygiene

- **TodoWrite (`todo_write` tool)**: agent maintains its own `[{content, status}]` task list in `AgentTools.todos`. Surfaced as a trailing text block on every tool_results turn so it stays anchored even after microcompaction. See `src/agent/tools.ts` `todoWriteTool` and `renderTodos`. The list lives only in the loop run; not persisted.
- **Microcompaction**: every 6 iterations starting at iter 12, old tool_results from "noisy" tools (`read_file`, `grep`, `run_bash`, `fetch_url`, `list_files`, `get_pr`, `get_linear_issue`, Cloudflare/D1 reads) get replaced with a placeholder. Keeps the last 6 untouched. Each compaction event invalidates the prompt cache once, then subsequent turns benefit from a smaller cached prefix. Excluded from compaction: write/edit/commit (short confirms anyway), `todo_write`, `finish`, Linear mutation tools. See `src/agent/microcompact.ts`.
- **Sub-agent dispatch (`dispatch_subagent` tool)**: spawns a fresh read-only agent loop with the parent's GLM client, executor, and read-only deps. Used for one-off investigations ("find every caller of X") that would otherwise pollute the main transcript with grep results. 1-deep recursion guard via `disableSubagent`. Read-only enforcement at the toolset level (`readOnly` flag in `ToolsetOptions` skips write_file/edit_file/commit/Linear-mutation tools). See `runSubagent` in `src/agent/loop.ts`.

## Deploy / service

Gary runs on this Mac (the development machine; there is no remote host) as the user LaunchAgent `com.707labs.gary`. `scripts/com.707labs.gary.plist` is the template for `~/Library/LaunchAgents/com.707labs.gary.plist`: it carries the whole runtime environment (Hermes executor pins, Slack config paths and content hashes) and a `__GARY_RELEASE__` placeholder for `GARY_CONVERSATION_RUNTIME_RELEASE`. Logs at `~/Library/Logs/gary/{stdout,stderr}.log`. State at `~/.gary/`.

`bun run deploy` (`scripts/deploy.sh`) refuses a tree with modified tracked files, runs install/typecheck/tests, renders the plist with HEAD as the pin, restarts the agent (SIGTERM drains the conversation runtimes first) and fails unless `gary booted` appears without `shared conversation unavailable`. `src/readonly-startup.ts` rejects any start where HEAD or the tracked tree differs from the pin, so editing files and kickstarting the agent crash-loops with `readonly_release_mismatch`. Commit, deploy, verify, then push. Paths and hashes in the template are the reviewed deployment; change them only with a review, and never edit consumed receipts.

`bun run deploy -- --tickets` installs `scripts/com.707labs.gary.tickets.plist` instead: `GARY_RUNTIME_MODE=legacy`, Linear tickets in the offline Docker executor, no Slack. Startup rejects Slack and conversation settings in that mode, so the two deployments replace each other. It has no release pin. See README "ticket mode" for what to check first.

Runtime configs and the Slack credentials file are referenced by absolute path from the plist. Several still live under `~/Documents/Codex/2026-10-07/...` where the sessions that produced them wrote them. Loaders require a canonical absolute path, 0700 parent, 0600 single-link regular file and no symlinks; the DM config must move together with its sibling `context.sqlite`, and the project config with its `project-memory.sqlite`.

## Runtime boundaries

`GARY_SPEC.md §16` contains historical non-goals. Current boundaries include:
- DockerExecutor is implemented. The Hermes canary requires the reviewed image/cache profile with no network; native workers have no host credentials or workspace mount.
- No webhook receivers — polling is fine
- No automatic merging of Gary's own PRs (architectural, not deferred)
- ~~No multi-repo support~~ — implemented 2026-04-25 via `GARY_REPO_MAP` (ERT/BIRD/GREEN under the 707-Labs org)

New capabilities must preserve the existing authorization, canonical owners and spending controls. Conversation skill proposals are contextual data until their workflow/code changes are tested and reviewed.

## When something breaks

1. Check `~/Library/Logs/gary/stderr.log` (`bun run logs` tails stdout). Slack ingress lines (`slack ingress`, stage names in `src/slack/ingress-diagnostics.ts`) show why a message was or wasn't answered; the emitter goes quiet after 256 lines per process.
2. Check SQLite: `sqlite3 ~/.gary/state/gary.db 'SELECT * FROM events ORDER BY id DESC LIMIT 20;'`
3. Use the reviewed task lifecycle to stop or escalate work. Preserve closed trials, action owners, spend holds and receipts; never reset a latched stop by changing SQL state.
