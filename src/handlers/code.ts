import type { SpendLedger, CodingSpendRole } from "../spend.ts";
import { readRuntimeDiagnostic, diagnosticFromError, RuntimeDiagnosticError, RuntimeDiagnosticDeadlineError, type RuntimeDiagnostic } from "../hermes/runtime-diagnostics.ts";
import { resolve } from "node:path";
import type { ActionVerification } from "../verification-policy.ts";
import type { TrustedHostCheckReceipt } from "../review/prompts.ts";
import type { CloudflareClient } from "../adapters/cloudflare.ts";
import type { GitHubClient } from "../adapters/github.ts";
import { GLMClient } from "../adapters/glm.ts";
import type { AssignedIssue, IssueComment, LinearAdapter } from "../adapters/linear.ts";
import { type AgentLoopArgs, type AgentLoopResult, type PhaseSpec, runAgentLoop, type RunLogEntry } from "../agent/loop.ts";
import { composeSystemPrompt } from "../agent/prompts.ts";
import { discardCandidate, listUncommitted, openCandidate, type Candidate } from "../candidate.ts";
import {
  assertRemoteBase,
  BranchMovedError,
  captureCommit,
  validatePinnedGitBase,
  type PinnedGitBase,
  createWorktree,
  ensureBareClone,
  getCommitLog,
  getDiff,
  getRemoteBranch,
  gitMust,
  hasCommitsAhead,
  pushBranch,
  rebaseOntoFreshBase,
  slugify,
  squashReviewed,
} from "../git.ts";
import { createWorkspaceExecutor, releaseWorkspace, type WorkspaceExecutorProfile } from "../executors/factory.ts";
import { bindExecutorDeadline, type Executor, type ExecResult } from "../executors/index.ts";
import { ExecutorCleanupGuard, ExecutorCleanupUncertainError } from "../executors/cleanup-guard.ts";
import { createDeadline, DeadlineExceededError, throwIfExpired, type DeadlineOptions } from "../deadline.ts";
import { log } from "../logger.ts";
import {
  formatProjectContext,
  loadProjectContext,
  loadSkillIndex,
} from "../skills.ts";
import type { DB } from "../state/db.ts";
import { recordEvent, recordPr, setTerminalState } from "../state/queries.ts";
import { markReviewPassEscalated } from "../state/review-queries.ts";
import type { ReviewConfig } from "../config.ts";
import { chainWithOrder } from "../providers.ts";
import { runReviewer, type ReviewerResult } from "../review/runner.ts";
import { findUntestedExports, findUnwiredIdentifiers } from "../review/precheck.ts";
import { synthesizeReviewRejectedBody } from "../escalate.ts";

const BASE_BRANCH = "main";
const CHECK_COMMAND = "bun run check";
const CHECK_TIMEOUT_MS = 10 * 60_000;
const FIXUP_MAX_ITERATIONS = 15;
const FIXUP_OUTPUT_BUDGET = 8000;

// Read-only tools advertised in the investigate phase. Anything that
// mutates the workspace (write_file, edit_file, run_bash, commit) or ends
// the loop (finish) is hidden until the model transitions to implement.
// `todo_write` and `dispatch_subagent` are both safe and useful here:
// laying out a plan as todos and offloading wide investigations to a
// sub-agent are exactly what this phase is for.
const INVESTIGATE_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "read_file",
  "grep",
  "list_files",
  "fetch_url",
  "get_linear_issue",
  "get_pr",
  "query_cloudflare_logs",
  "list_cloudflare_invocations",
  "d1_query",
  "todo_write",
  "dispatch_subagent",
  "report_blocked",
]);

/**
 * Two-phase loop for the CODE handler. Investigate forces the model to
 * read the code and form a plan before being able to write; the model
 * voluntarily ends the phase by producing a turn with no tool calls
 * (signalling "done exploring") OR is forced over by hitting the
 * investigate cap. The implement phase opens with a forcing message
 * directing the model to write a brief plan, implement, and call finish.
 *
 * Iteration budgets are scaled by classification scope: small tickets get
 * a tight cap (rename a button, fix a typo) while medium tickets get the
 * historical 15/35 budget. L tickets are already auto-bounced upstream.
 */
function phaseBudget(scope: "S" | "M" | "L"): { investigate: number; implement: number } {
  if (scope === "S") return { investigate: 8, implement: 20 };
  // M is the historical flat cap (50 total). L never reaches here.
  return { investigate: 15, implement: 35 };
}

function buildCodePhases(scope: "S" | "M" | "L" = "M", checkCommand = CHECK_COMMAND): readonly PhaseSpec[] {
  const { investigate, implement } = phaseBudget(scope);
  return [
    {
      name: "investigate",
      maxIter: investigate,
      allowedTools: INVESTIGATE_ALLOWED_TOOLS,
      nudgeMessage:
        "you've used most of your investigate budget. wrap up exploration on your next turn — finish reading what's needed and end your turn without tool calls so you can move to the implement phase.",
    },
    {
      name: "implement",
      maxIter: implement,
      entryMessage:
        `good — you've explored. now: (1) write a 3-5 bullet plan, (2) implement the change and commit, (3) run \`${checkCommand}\` and fix anything you broke, (4) call finish() after verification passes. If you're stuck or cannot verify, call report_blocked with the concrete error, partial work, and needed human action. After two attempts reproduce the same failure without new evidence, stop and report the blocker.`,
      nudgeMessage:
        "you're approaching the iteration cap. If verified, commit and call finish(). Otherwise call report_blocked with partial progress and the specific unresolved error; do not claim verification passed.",
    },
  ];
}

function checkFixupTaskInstructions(checkCommand: string): string {
  return `Your previous turn ended with finish() but \`${checkCommand}\` is failing. Fix the errors caused by your changes, commit, then call finish() again.

Rules:
- Run \`${checkCommand}\` and confirm it exits 0 BEFORE calling finish.
- Only fix what's broken — don't refactor unrelated code.
- If the failure is in code you didn't touch, investigate before assuming it's pre-existing. ${checkCommand === CHECK_COMMAND ? "The host runs the same command before it pushes, so anything failing here will block your push." : "The host requires this gate to pass before publication."}
- Commit your fix-up changes before calling finish. The host checks a clean checkout of your last commit, with dependencies installed from its lockfile. Anything you leave uncommitted is not in it, and will not be published.
- First distinguish a changed-code failure from an existing repository failure or unavailable tooling/dependencies. Cite the first actionable error; do not change unrelated code to bypass an environment problem.
- After two attempts reproduce the same failure without new evidence, call report_blocked with the error and partial progress. A blocked exit does not require a passing check.`;
}

function codeTaskInstructions(checkCommand: string): string {
  return `You are working on a Linear ticket for 707 Labs. Make the smallest change that solves the ticket and stop.

You can use tools to read, edit, run bash commands, and commit. When you're done, call finish() with a one-sentence summary.

Rules:
- Read before you write. Look at the existing code, the project's conventions (CLAUDE.md, AGENTS.md, .claude/skills/), and any related files before changing anything.
- Make the smallest change that solves the ticket. Don't refactor unrelated code.
- BEFORE calling finish, run \`${checkCommand}\`${checkCommand === CHECK_COMMAND ? " (the project's typecheck/svelte-check command)" : " (the host-required full verification gate)"}. If there are errors caused by your changes, fix them and re-run. ${checkCommand === CHECK_COMMAND ? "The host runs the same command before it pushes and will not push if it fails." : "The host independently verifies this gate before publication."}
- Run other tests if there's an obvious command for the area you touched (look at package.json scripts and tests in the changed file's directory). If tests fail, try to fix them.
- If the ticket is ambiguous, make a reasonable choice and note it in finish()'s summary.
- If you cannot complete or verify the task, call report_blocked with the concrete blocker, partial work, and what a human must resolve. Do not use finish() for partial progress.
- Don't install new dependencies unless the ticket clearly requires it.
- Commit your changes before calling finish. The host checks, reviews and publishes your last commit from a clean checkout; leave nothing uncommitted.`;
}

export const PR_BODY_TASK_INSTRUCTIONS = `Write a PR body for the changes you just made. Use voice.md examples 5 (small, confident) and 6 (medium, with uncertainty) as your structural template — match that exact format. Pick the level of detail based on the size and certainty of this change.

Output ONLY the PR body markdown. Do not output the title — the title is generated separately. Do not output any preamble like "Here is the PR body".

The Summary describes what the diff actually does, not what you originally planned. The diff is the source of truth. If your finish summary, the ticket title, or your initial framing doesn't match what the diff actually changed, trust the diff and describe what landed. Open the file list if you have to — every section in the body should be defensible by pointing at a hunk.

Required sections, in order:
1. \`## Summary\` — 1-3 short paragraphs and/or bullets explaining what changed and why. Lead with the most important change.
2. \`## Things i'm less sure about\` — only if there's genuine uncertainty. Skip the section entirely if the change is small and confident.
3. \`## Verification\` — paste the reviewer's verification report verbatim. Do not edit, summarize, or paraphrase.
4. \`## Test plan\` — markdown checklist. Each line is \`- [x] <command>\` for things you ran, \`- [ ] <thing>\` for things still to verify (always include \`- [ ] CI green\`). At minimum include the typecheck command you ran (\`bun run check\` or equivalent).
5. \`## Follow-ups\` — only if there are genuine related tasks not in scope here.
6. A blank line, then \`closes [<TICKET-ID>]\` (uppercase).
7. A blank line, then a parenthetical "(i'm gary — ai agent. <specific things to double-check>.)" line.
8. A blank line, then the signature: \`🤖 Generated by [gary-707-labs](https://github.com/apps/gary-707-labs)\`

Voice rules: lowercase-friendly, contractions, terse. Don't fake confidence — if you're uncertain, say so in the "less sure about" section. If the test plan only has one or two items, that's fine — don't pad.`;

export const PR_TITLE_TASK_INSTRUCTIONS = `Write a PR title in conventional commit format with a Linear ticket suffix.

Format: \`<type>(<scope>): <description> (<TICKET-ID>)\`

- type: one of feat, fix, refactor, chore, docs, test, perf
- scope: optional but encouraged — derive from the area of code changed (e.g., screenshot, scryfall, hotkey, decks)
- description: lowercase, no leading capital, no trailing period, present tense ("add x" not "added x" or "adds x")
- ticket: include the ticket ID in parentheses at the end, uppercase, no \`closes\` keyword

Output ONLY the title on a single line. No quotes, no preamble.

Examples:
\`feat(hotkey): extend F to toggle face-down on morph cards (ERT-1615)\`
\`fix(scryfall): split rate limiter into interactive and batch queues (ERT-1610)\`
\`refactor(delta): audit PlayerStateDelta against PlayerGameState (ERT-1613)\``;

export type AdmittedCodeLoopRunner = typeof runAgentLoop;

/** Point-in-time host observations, not a lock or an immutable workspace proof. */
export interface CodeGitObservation {
  headSha: string | null;
  worktreeClean: boolean | null;
}

/** Exact committed artifact observed throughout the opt-in publication guard. */
export interface CodePublicationArtifact {
  headSha: string;
  baseSha: string;
  treeSha: string;
  worktreeClean: true;
}

/** Emitted only after existing check/review/push/PR branches complete successfully.
 * The caller must bind this receipt to its canonical action and independently
 * confirm ledger closure. Different/missing SHAs never mean exact-head approval.
 */
export interface CodePublicationReceipt {
  issueId: string;
  repo: string;
  branch: string;
  prNumber: number;
  prUrl: string;
  draft: boolean;
  admittedRuntime: boolean;
  requiredCheck: {
    command: string;
    passed: boolean;
    exitCode: number;
    timedOut: boolean;
    afterCheck: CodeGitObservation;
  };
  review: { fingerprint: string; verdict: "approve"; afterApproval: CodeGitObservation };
  publication: { beforePush: CodeGitObservation; afterPush: CodeGitObservation; remoteHeadSha: string | null;
    /** Actual base returned with PR creation, never copied from intended configuration. */
    remoteBase?: PinnedGitBase | null };
  postRebaseCheck: "not_run" | "passed" | "failed_reverted" | "incomplete";
  /** Present only after strict check/review/publication artifact comparisons pass. */
  exactArtifact?: CodePublicationArtifact;
  /** Explicit host-selected PR base, also bound by exactArtifact.baseSha. */
  publicationBase?: PinnedGitBase;
}

export interface CodeHandlerDeps {
  db: DB;
  /** Same canonical host ledger; roles only surround trusted review/publication calls. */
  spend?: SpendLedger;
  linear: LinearAdapter;
  github: GitHubClient;
  glm: GLMClient;
  cloudflare: CloudflareClient | null;
  reposDir: string;
  workspacesDir: string;
  agentLoopMaxIterations: number;
  agentLoopTimeoutMs: number;
  /** Trusted host lifetime, composed with this action's existing deadline. */
  signal?: AbortSignal;
  /**
   * Optional runner supplied by a host that admits each invocation against the
   * existing owner, executor, ledger and shared deadline. Used for the primary
   * loop and both fix-up stages. Omission keeps the current runner unchanged.
   * An injected failure never falls back or publishes partially completed work.
   */
  runAdmittedAgentLoop?: AdmittedCodeLoopRunner;
  /** Reviewer pass config — provider order, max rounds, per-round caps. */
  review: ReviewConfig;
  /** Optional run-level guard checked before publishing any branch or PR. */
  assertCanPublish?: () => void;
  /** Trusted canary opt-in. Legacy publication behavior is unchanged on omission. */
  strictPublicationArtifact?: true;
  /** Protected activation base; task/model text cannot select a PR base. */
  codeBase?: PinnedGitBase;
  /** Trusted coding-only profile shared by primary, fixups, checks and reviewer. */
  workspaceExecutorProfile?: WorkspaceExecutorProfile;
  /** Shared host-owned command ceilings and attempt counts for this coding action. */
  verification?: ActionVerification;
  /** Trusted host-only readiness persistence; never a publication authorization.
   * Failure is recorded without relabeling an already-created PR as a failure.
   */
  onPublicationReceipt?: (receipt: Readonly<CodePublicationReceipt>) => void | Promise<void>;
}

function withCodingSpendRole<T>(deps: CodeHandlerDeps, issueId: string, role: CodingSpendRole, fn: () => T): T {
  return deps.spend ? deps.spend.withSpendScope(issueId, fn, { codingRole: role }) : fn();
}

export interface CodeHandlerArgs {
  issue: AssignedIssue;
  comments: readonly IssueComment[];
  repo: string; // "owner/repo"
  /**
   * Classifier-assigned scope. Used to scale the agent loop iteration caps:
   * S tickets get a tighter budget (28 iters total) than M (50). L is
   * already auto-bounced before reaching here. Optional — old call paths
   * without scope info default to M.
   */
  scope?: "S" | "M" | "L";
  /** Publish this ticket's PR as a draft; existing intake defaults to ready. */
  draftPr?: boolean;
}

export interface CodeHandlerResult {
  diagnostic?: RuntimeDiagnostic;
  status: "pr_opened" | "no_changes" | "agent_failed" | "blocked" | "timeout" | "check_failed" | "review_failed";
  prUrl?: string;
  prNumber?: number;
  branch: string;
  summary: string | null;
}


/** The optional seam changes no credentials, providers, intake or publication authority. */
async function runCodeAgentLoop(deps: CodeHandlerDeps, args: AgentLoopArgs): Promise<AgentLoopResult> {
  const admitted = deps.runAdmittedAgentLoop;
  if (admitted || deps.signal) throwIfExpired(args);
  const result = await (admitted ?? runAgentLoop)(args);
  if (deps.signal) throwIfExpired(args);
  if (admitted) {
    throwIfExpired(args);
    // The legacy runner may salvage commits after an incomplete loop. A newly
    // admitted runtime must finish explicitly before checks/review/publication
    // proceed. Keep blocked/timeout handling in the existing caller branches.
    const timeoutDiagnostic = result.status === "timeout" ? readRuntimeDiagnostic(result.diagnostic) : undefined;
    if (timeoutDiagnostic) throw new RuntimeDiagnosticDeadlineError(timeoutDiagnostic);
    if (result.status !== "finished" && result.status !== "blocked" && result.status !== "timeout") {
      const diagnostic = readRuntimeDiagnostic(result.diagnostic);
      if (diagnostic) throw new RuntimeDiagnosticError("admitted_code_loop_failed",diagnostic);
      throw new Error(`Admitted code loop did not finish (${result.status})`);
    }
  }
  return result;
}

function selectedCheckCommand(deps: CodeHandlerDeps): string {
  return deps.verification?.policy.publicationCommand ?? CHECK_COMMAND;
}

function runRequiredCheck(deps: CodeHandlerDeps, executor: Executor): Promise<ExecResult> {
  const verification = deps.verification;
  if (!verification) return executor.run(CHECK_COMMAND, { timeoutMs: CHECK_TIMEOUT_MS });
  const command = verification.policy.publicationCommand;
  return verification.run(command, { timeoutMs: verification.policy.commands[command]!.timeoutMs },
    boundedOpts => executor.run(command, boundedOpts));
}

export async function runCodeHandler(
  deps: CodeHandlerDeps,
  args: CodeHandlerArgs,
): Promise<CodeHandlerResult> {
  const cleanupGuard = new ExecutorCleanupGuard();
  const budget = createDeadline({ timeoutMs: deps.agentLoopTimeoutMs,
    signal: deps.signal ? AbortSignal.any([deps.signal, cleanupGuard.signal]) : cleanupGuard.signal });
  try {
    deps.verification?.bindDeadline(budget.deadlineMs, budget.signal);
    const run = () => runCodeHandlerWithinDeadline(deps, args, budget, cleanupGuard);
    // Includes native, reviewer and auxiliary transports, even if a caller catches
    // the tool error or ignores the action signal. Existing outer guards compose.
    return await (deps.spend ? deps.spend.withPaidRequestGuard(() => cleanupGuard.assertSafe(), run) : run());
  } catch (err) {
    // A child timeout with uncertain removal is not an ordinary timeout or a
    // recoverable tool error. Retain the exact fence even after a swallowed error.
    try { cleanupGuard.assertSafe(); } catch (failure) {
      try {
        if (failure instanceof ExecutorCleanupUncertainError) {
          recordEvent(deps.db, { eventType: "executor_cleanup_uncertain", ticketLinearId: args.issue.id,
            payload: failure.evidence });
        }
      } finally { throw failure; }
    }
    // Host shutdown drains in-flight work but starts no timeout escalation writes.
    if (deps.signal?.aborted) throw deps.signal.reason ?? err;
    if (!(err instanceof DeadlineExceededError) && !budget.signal.aborted) throw err;
    await escalateToReporter(deps, args, "timeout");
    return {
      status: "timeout",
      branch: `${args.issue.identifier}-${slugify(args.issue.title)}`,
      summary: "Shared execution deadline exhausted; remaining work was stopped.",
      ...(diagnosticFromError(err) ? {diagnostic:diagnosticFromError(err)!} : {}),
    };
  } finally {
    budget.dispose();
    try { await discardCandidate(resolve(deps.workspacesDir, args.issue.identifier), cleanupGuard); }
    catch (err) { log.warn("could not delete the checkouts used for check and review", { issue: args.issue.identifier, error: err instanceof Error ? err.message : String(err) }); }
  }
}

/** A commit that passed the required check, in the checkout it passed in. */
interface CheckedCandidate {
  candidate: Candidate;
  postRebaseCheck: CodePublicationReceipt["postRebaseCheck"];
}
type CheckOutcome =
  | ({ passed: true } & CheckedCandidate)
  /** The check failed, or it passed but the agent left work out of its commit. */
  | { passed: false; result: ExecResult; uncommitted: readonly string[] };

/** Install the commit's own dependencies, then run the required check on it. */
async function checkCandidate(deps: CodeHandlerDeps, candidate: Candidate): Promise<ExecResult> {
  const { installCommand, executor } = candidate;
  if (installCommand) {
    const opts = { timeoutMs: CHECK_TIMEOUT_MS };
    const install = await (deps.verification ? deps.verification.run(installCommand, opts, bounded => executor.run(installCommand, bounded)) : executor.run(installCommand, opts));
    if (install.exitCode !== 0 || install.timedOut) {
      return { ...install, exitCode: install.exitCode || 1, stdout: `$ ${installCommand}\n${install.stdout}` };
    }
    await candidate.keepDependencies();
  }
  return await runRequiredCheck(deps, executor);
}

type CodeBudget = ReturnType<typeof createDeadline>;

async function runCodeHandlerWithinDeadline(
  deps: CodeHandlerDeps,
  args: CodeHandlerArgs,
  budget: CodeBudget,
  cleanupGuard: ExecutorCleanupGuard,
): Promise<CodeHandlerResult> {
  budget.throwIfExpired();
  const [owner, name] = args.repo.split("/") as [string, string];

  const branch = `${args.issue.identifier}-${slugify(args.issue.title)}`;
  const worktreePath = resolve(deps.workspacesDir, args.issue.identifier);
  const checkCommand = selectedCheckCommand(deps);
  const strictArtifact = deps.strictPublicationArtifact === true;
  if (deps.strictPublicationArtifact !== undefined && !strictArtifact) throw new Error("invalid_strict_publication_policy");
  const codeBase = deps.codeBase === undefined ? undefined : Object.freeze({ ...deps.codeBase });
  if (codeBase) {
    validatePinnedGitBase(codeBase);
    if (!strictArtifact || codeBase.branch === branch) throw new Error("invalid_code_base_policy");
  }
  const baseBranch = codeBase?.branch ?? BASE_BRANCH;
  const baseRef = codeBase?.commit ?? baseBranch;
  const sameArtifact = (left: CodePublicationArtifact, right: CodePublicationArtifact) =>
    left.headSha === right.headSha && left.baseSha === right.baseSha && left.treeSha === right.treeSha;
  // Both look at the agent's workspace. What gets checked, reviewed and pushed is
  // the captured commit, so in strict mode a difference between them is an error.
  const observeArtifact = async (): Promise<CodePublicationArtifact> => {
    budget.throwIfExpired();
    try {
      const headSha = await capture();
      const parts = (await gitMust(["rev-parse", `${headSha}^{tree}`, `refs/heads/${baseBranch}^{commit}`], { ...budget, cwd: bareDir })).stdout.trim().split("\n");
      if (parts.length !== 2 || parts.some(sha => !/^[a-f0-9]{40}$/.test(sha)) || (codeBase && parts[1] !== codeBase.commit)
          || (await listUncommitted(executor)).length > 0) throw new Error();
      budget.throwIfExpired();
      return { headSha, treeSha: parts[0]!, baseSha: parts[1]!, worktreeClean: true };
    } catch { budget.throwIfExpired(); throw new Error("strict_publication_artifact_unverified"); }
  };
  let checkStartedArtifact: CodePublicationArtifact | undefined;
  let checkedArtifact: CodePublicationArtifact | undefined;
  const beforeRequiredCheck = strictArtifact ? async () => {
    checkedArtifact = undefined;
    checkStartedArtifact = await observeArtifact();
  } : undefined;
  const assertCheckedArtifact = strictArtifact ? async () => {
    if (!checkedArtifact || !sameArtifact(checkedArtifact, await observeArtifact())) throw new Error("strict_publication_artifact_changed");
  } : undefined;
  const observeGit = async (): Promise<CodeGitObservation> => {
    if (!deps.onPublicationReceipt) return { headSha: null, worktreeClean: null };
    try {
      return { headSha: await capture(), worktreeClean: (await listUncommitted(executor)).length === 0 };
    } catch { return { headSha: null, worktreeClean: null }; }
  };
  let requiredCheck: CodePublicationReceipt["requiredCheck"] | undefined;
  const observeRequiredCheck = deps.onPublicationReceipt || strictArtifact ? async (result: ExecResult) => {
    if (strictArtifact) {
      const after = await observeArtifact();
      if (result.exitCode !== 0 || result.timedOut || !checkStartedArtifact || !sameArtifact(checkStartedArtifact, after)) throw new Error("strict_publication_check_unverified");
      checkedArtifact = after;
    }
    requiredCheck = { command: checkCommand, passed: result.exitCode === 0 && !result.timedOut,
      exitCode: result.exitCode, timedOut: result.timedOut, afterCheck: await observeGit() };
  } : undefined;

  const getHostCheck = deps.verification && strictArtifact ? (): TrustedHostCheckReceipt => {
    if (!checkedArtifact || !requiredCheck?.passed || requiredCheck.timedOut || requiredCheck.exitCode !== 0) {
      throw new Error("strict_publication_check_unverified");
    }
    return Object.freeze({ command: checkCommand, exitCode: 0, timedOut: false,
      exactArtifact: Object.freeze({ ...checkedArtifact }) });
  } : undefined;

  log.info("code handler starting", {
    issue: args.issue.identifier,
    repo: args.repo,
    branch,
    worktreePath,
  });

  const freshUrl = await deps.github.cloneUrl(owner, name);
  budget.throwIfExpired();
  const bareDir = await ensureBareClone({
    owner,
    repo: name,
    reposDir: deps.reposDir,
    ...(codeBase ? { base: codeBase } : {}),
    freshTokenUrl: freshUrl,
    deadlineMs: budget.deadlineMs,
    signal: budget.signal,
  });

  // An earlier run may have left the branch behind, and this one replaces it. If
  // it changes after this point, someone else is using it: see pushBranch.
  const limits = { deadlineMs: budget.deadlineMs, signal: budget.signal };
  const remoteAtStart = await getRemoteBranch({ bareDir, freshTokenUrl: freshUrl, branch, ...limits });

  const viewer = await deps.github.getViewer();
  budget.throwIfExpired();
  const authorEmail = `${viewer.login}@users.noreply.github.com`;

  await releaseWorkspace(worktreePath, { deadlineMs: budget.deadlineMs, signal: budget.signal });
  await createWorktree({
    bareDir,
    worktreePath,
    branch,
    baseBranch,
    ...(codeBase ? { expectedBaseCommit: codeBase.commit } : {}),
    authorName: viewer.login,
    authorEmail,
    deadlineMs: budget.deadlineMs,
    signal: budget.signal,
  });

  const executor = bindExecutorDeadline(createWorkspaceExecutor(worktreePath,
    { cleanupGuard, ...(deps.workspaceExecutorProfile ? { profile: deps.workspaceExecutorProfile } : {}) }), budget);
  const system = composeSystemPrompt({ taskInstructions: codeTaskInstructions(checkCommand) });
  const projectSection = formatProjectContext(
    loadProjectContext(worktreePath),
    loadSkillIndex(worktreePath),
  );
  const ticketMessage = renderTicketForAgent(args.issue, args.comments, {
    worktreePath,
    branch,
  });
  const taskMessage = projectSection
    ? `${projectSection}\n\n---\n\n${ticketMessage}`
    : ticketMessage;

  const loopResult = await runCodeAgentLoop(deps, {
    glm: deps.glm,
    executor,
    systemPrompt: system,
    task: taskMessage,
    maxIterations: deps.agentLoopMaxIterations,
    phases: buildCodePhases(args.scope, checkCommand),
    timeoutMs: deps.agentLoopTimeoutMs,
    deadlineMs: budget.deadlineMs,
    signal: budget.signal,
    temperature: 0.3,
    linear: deps.linear,
    currentIssue: {
      id: args.issue.id,
      identifier: args.issue.identifier,
      teamId: args.issue.teamId,
    },
    github: deps.github,
    defaultRepo: args.repo,
    finishGateCommand: checkCommand,
    ...(deps.cloudflare ? { cloudflare: deps.cloudflare } : {}),
  });

  log.info("agent loop done", {
    issue: args.issue.identifier,
    status: loopResult.status,
    phase: loopResult.phase,
    iterations: loopResult.iterations,
    inputTokens: loopResult.inputTokens,
    outputTokens: loopResult.outputTokens,
    cacheCreationTokens: loopResult.cacheCreationTokens,
    cacheReadTokens: loopResult.cacheReadTokens,
  });

  if (loopResult.status === "blocked") {
    await escalateToReporter(deps, args, "blocked", loopResult.summary);
    return { status: "blocked", branch, summary: loopResult.summary };
  }
  budget.throwIfExpired();
  if (loopResult.status === "timeout") throw new DeadlineExceededError();

  const capture = () => captureCommit({ bareDir, worktreePath, branch, ...limits });
  const hasCommits = await hasCommitsAhead(bareDir, baseRef, await capture(), budget);

  if (loopResult.status !== "finished") {
    if (hasCommits) {
      log.warn("agent did not finish but has commits; opening PR anyway", {
        issue: args.issue.identifier,
        status: loopResult.status,
      });
    } else {
      // No commits and didn't finish cleanly — escalate.
      await escalateToReporter(deps, args, loopResult.status);
      return { status: "agent_failed", branch, summary: null };
    }
  }

  if (!hasCommits) {
    const summary = loopResult.summary ?? "no changes needed";
    await deps.linear.postComment(
      args.issue.id,
      `i looked at this but didn't end up changing anything. ${summary}`,
    );
    await reassignToReporter(deps, args);
    setTerminalState(deps.db, args.issue.id, "escalated");
    return { status: "no_changes", branch, summary };
  }

  const candidateOptions = { bareDir, worktreePath, branch, baseBranch, authorName: viewer.login, authorEmail, cleanupGuard, ...limits,
    ...(deps.workspaceExecutorProfile ? { profile: deps.workspaceExecutorProfile } : {}) };
  /** Check the agent's last commit in the form it would be published. */
  const checkWork = async (): Promise<CheckOutcome> => {
    await beforeRequiredCheck?.();
    const captured = await capture();
    // Strict mode publishes the agent's commit itself and has just refused uncommitted work.
    if (strictArtifact) {
      if (captured !== checkStartedArtifact?.headSha) throw new Error("strict_publication_artifact_changed");
      const candidate = await openCandidate(candidateOptions, captured);
      const result = await checkCandidate(deps, candidate);
      if (result.exitCode !== 0) return { passed: false, result, uncommitted: [] };
      await observeRequiredCheck?.(result);
      return { passed: true, candidate, postRebaseCheck: "not_run" };
    }
    const uncommitted = await listUncommitted(executor);
    const own = await squashReviewed({ bareDir, base: baseRef, commit: captured, ...limits });
    const rebase = await rebaseOntoFreshBase({ bareDir, branch, commit: own, freshTokenUrl: await deps.github.cloneUrl(owner, name), baseBranch, ...limits });
    if (rebase.kind === "conflict") {
      log.warn("rebase onto main conflicted; using the un-rebased change", { issue: args.issue.identifier, branch });
    }
    // On the latest main if it passes there, else on the main it was written against.
    if (rebase.kind === "clean" && uncommitted.length === 0) {
      const candidate = await openCandidate(candidateOptions, rebase.postRebaseSha);
      const result = await checkCandidate(deps, candidate);
      if (result.exitCode === 0) {
        await observeRequiredCheck?.(result);
        return { passed: true, candidate, postRebaseCheck: result.timedOut ? "incomplete" : "passed" };
      }
      log.warn("check failed on the latest main; trying the un-rebased change", { issue: args.issue.identifier, branch, exitCode: result.exitCode });
    }
    const candidate = await openCandidate(candidateOptions, own);
    const result = await checkCandidate(deps, candidate);
    if (result.exitCode !== 0 || uncommitted.length > 0) return { passed: false, result, uncommitted };
    await observeRequiredCheck?.(result);
    return { passed: true, candidate, postRebaseCheck: rebase.kind === "clean" ? "failed_reverted" : "not_run" };
  };

  // Trust-but-verify the check gate. The agent task instructions tell it
  // to run `bun run check` before finish, but it doesn't always honor that
  // (see ERT-1645). Running it here lets us catch the failure and feed it
  // back to the agent for a fix-up cycle. Nothing later would catch it: host
  // Git skips the repo's pre-push hook (see host-git.ts).
  const checked = await ensurePostFinishCheckPasses(deps, args, { executor, system, budget, checkWork });
  if (typeof checked === "string") {
    return { status: checked, branch, summary: loopResult.summary };
  }

  // ===== reviewer pass =====
  const reviewerGlm = new GLMClient(
    chainWithOrder(deps.glm.chain, deps.review.providerOrder),
  );
  const reviewFingerprint = `${args.issue.id}:${Date.now()}`;
  const reviewOutcome = await runReviewLoop(deps, args, {
    executor,
    primaryRunLog: loopResult.runLog,
    reviewerGlm,
    fingerprint: reviewFingerprint,
    baseRef,
    bareDir,
    checked,
    checkWork,
    budget,
    ...(assertCheckedArtifact ? { assertCheckedArtifact } : {}),
    ...(getHostCheck ? { getHostCheck } : {}),
  });
  if (reviewOutcome.kind === "escalated") {
    return {
      status: reviewOutcome.status ?? "review_failed",
      branch,
      summary: reviewOutcome.summary ?? loopResult.summary,
    };
  }
  const verificationReport = reviewOutcome.verificationReport;
  await assertCheckedArtifact?.();
  // Publish the commit that was checked and approved. Nothing may change it after this.
  const publishCommit = reviewOutcome.checked.candidate.commit;
  const postRebaseCheck = reviewOutcome.checked.postRebaseCheck;
  if (strictArtifact && publishCommit !== checkedArtifact?.headSha) throw new Error("strict_publication_artifact_changed");
  const afterApproval = deps.onPublicationReceipt ? await observeGit() : { headSha: null, worktreeClean: null };
  if (deps.onPublicationReceipt) budget.throwIfExpired();
  const freshUrlForPush = await deps.github.cloneUrl(owner, name);
  budget.throwIfExpired();
  if (strictArtifact) {
    const rebase = await rebaseOntoFreshBase({ bareDir, branch, commit: publishCommit, freshTokenUrl: freshUrlForPush, baseBranch,
      ...(codeBase ? { expectedBaseCommit: codeBase.commit } : {}), ...limits });
    if (rebase.kind !== "no_op" || rebase.sha !== publishCommit) throw new Error("strict_publication_rebase_changed");
    await assertCheckedArtifact!();
  }

  const diff = await getDiff(bareDir, baseRef, publishCommit, budget);
  const log_ = await getCommitLog(bareDir, baseRef, publishCommit, budget);

  const generatedPrBody = await withCodingSpendRole(deps, args.issue.id, "publication_body", () => composePrBody(deps, {
    issue: args.issue,
    branch,
    summary: loopResult.summary,
    diff,
    commitLog: log_,
    verificationReport,
    deadlineMs: budget.deadlineMs,
    signal: budget.signal,
  }));
  const prBody = codeBase && baseBranch !== BASE_BRANCH
    ? `${generatedPrBody}\n\nStacked base: \`${baseBranch}\` (\`${codeBase.commit}\`). This draft's diff is relative to that prerequisite branch.`
    : generatedPrBody;
  const prTitle = await withCodingSpendRole(deps, args.issue.id, "publication_title", () => composePrTitle(deps, {
    issue: args.issue,
    summary: loopResult.summary,
    diff,
    deadlineMs: budget.deadlineMs,
    signal: budget.signal,
  }));

  budget.throwIfExpired();
  const beforePush = deps.onPublicationReceipt ? await observeGit() : { headSha: null, worktreeClean: null };
  if (deps.onPublicationReceipt) budget.throwIfExpired();
  if (codeBase) await assertRemoteBase({ base: codeBase, freshTokenUrl: freshUrlForPush, bareDir,
    deadlineMs: budget.deadlineMs, signal: budget.signal });
  await assertCheckedArtifact?.();
  deps.assertCanPublish?.();
  try {
    await pushBranch({ bareDir, freshTokenUrl: freshUrlForPush, branch, sourceCommit: publishCommit, expectedRemote: remoteAtStart, ...limits });
  } catch (err) {
    if (!(err instanceof BranchMovedError)) throw err;
    // Another attempt would start from main and replace the branch, so a person has to ask for it.
    log.warn("branch changed during the run; not pushing", { issue: args.issue.identifier, error: err.message });
    const summary = `\`${branch}\` on ${args.repo} changed while i was working, so i left it alone and opened no PR. if you assign this back to me i'll start over and replace that branch, so move anything worth keeping off it first.`;
    await escalateToReporter(deps, args, "branch_moved", summary);
    return { status: "blocked", branch, summary };
  }
  budget.throwIfExpired();
  const afterPush = deps.onPublicationReceipt ? await observeGit() : { headSha: null, worktreeClean: null };
  if (deps.onPublicationReceipt) budget.throwIfExpired();
  if (codeBase) await assertRemoteBase({ base: codeBase, freshTokenUrl: freshUrlForPush, bareDir,
    deadlineMs: budget.deadlineMs, signal: budget.signal });
  await assertCheckedArtifact?.();
  deps.assertCanPublish?.();
  const pr = await deps.github.openPullRequest({
    owner,
    repo: name,
    head: branch,
    base: baseBranch,
    title: prTitle,
    body: prBody,
    draft: args.draftPr ?? false,
  });

  recordPr(deps.db, {
    githubId: pr.number, // we use number as a stable id within a repo for our purposes
    ticketLinearId: args.issue.id,
    repo: args.repo,
    prNumber: pr.number,
    branch,
  });

  // GitHub cannot lock the base branch across the API call. Preserve the real
  // delivery first, then reject unknown/drifted response evidence as unverified.
  const remoteBase = typeof pr.baseRef === "string" && typeof pr.baseSha === "string"
    ? { branch: pr.baseRef, commit: pr.baseSha } : null;
  if (codeBase && (remoteBase?.branch !== codeBase.branch || remoteBase.commit !== codeBase.commit
      || pr.headSha !== checkedArtifact?.headSha || pr.isDraft !== (args.draftPr ?? false))) {
    const summary = `PR created at ${pr.url}, but GitHub did not confirm the checked base, head and draft state. Publication is unverified; the recorded PR must be inspected before any further work.`;
    recordEvent(deps.db, { eventType: "code_publication_unverified", ticketLinearId: args.issue.id,
      payload: { prNumber: pr.number, prUrl: pr.url, intendedBase: codeBase, remoteBase,
        expectedHead: checkedArtifact?.headSha ?? null, remoteHead: pr.headSha, draft: pr.isDraft } });
    log.warn("created PR publication is unverified; preserving delivery without successful receipt", {
      issue: args.issue.identifier, pr: pr.url,
    });
    return { status: "blocked", branch, prUrl: pr.url, prNumber: pr.number, summary };
  }

  if (deps.onPublicationReceipt && requiredCheck) {
    try {
      await deps.onPublicationReceipt(Object.freeze({ issueId: args.issue.id, repo: args.repo, branch,
        prNumber: pr.number, prUrl: pr.url, draft: pr.isDraft, admittedRuntime: !!deps.runAdmittedAgentLoop,
        requiredCheck, review: { fingerprint: reviewFingerprint, verdict: "approve" as const, afterApproval },
        publication: { beforePush, afterPush, remoteHeadSha: /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(pr.headSha) ? pr.headSha : null,
          ...(codeBase ? { remoteBase } : {}) },
        postRebaseCheck, ...(codeBase ? { publicationBase: { ...codeBase } } : {}),
        ...(strictArtifact && checkedArtifact ? { exactArtifact: { ...checkedArtifact } } : {}) }));
    } catch {
      // A notification/persistence failure cannot erase the real PR delivery or
      // trigger another coding attempt. Missing receipt remains unready.
      try { recordEvent(deps.db, { eventType: "code_publication_receipt_failed", ticketLinearId: args.issue.id }); } catch { /* Delivery is already durable above. */ }
      log.warn("publication receipt persistence failed", { issue: args.issue.identifier });
    }
  }

  // PR creation is a legacy non-cancellable API call. Once its response arrives,
  // preserve the real delivery outcome even if it crossed the execution deadline.
  // Do not start follow-up remote writes after expiry.
  const published: CodeHandlerResult = {
    status: "pr_opened", prUrl: pr.url, prNumber: pr.number, branch,
    summary: loopResult.summary,
  };
  const publicationExpired = () => budget.signal.aborted || Date.now() >= budget.deadlineMs;
  if (publicationExpired()) {
    log.warn("PR recorded after deadline; skipping Linear follow-up", { issue: args.issue.identifier, pr: pr.url });
    return published;
  }
  try {
    await deps.linear.addPrAttachment(args.issue.id, pr.url, prTitle);
  } catch (err) {
    // Linear auto-detects [TICKET] references in PR bodies and creates
    // its own attachment via the GitHub integration. If we lose that race
    // we get "Duplicate attachment for duplicate url" — non-fatal; the
    // attachment exists either way.
    const message = err instanceof Error ? err.message : String(err);
    if (!/duplicate/i.test(message)) log.warn("PR opened but Linear attachment failed", {
      issue: args.issue.identifier, pr: pr.url, error: message,
    });
    else log.debug("attachment already exists (Linear auto-detected)", {
      issue: args.issue.identifier,
      pr: pr.url,
    });
  }
  if (!publicationExpired()) {
    try {
      await deps.linear.postComment(args.issue.id, `pr is up: ${pr.url}\n\n${loopResult.summary ?? ""}`.trim());
    } catch (err) {
      log.warn("PR opened but Linear notification failed", {
        issue: args.issue.identifier, pr: pr.url,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return published;
}

interface RenderTicketOpts {
  worktreePath: string;
  branch: string;
}

function renderTicketForAgent(
  issue: AssignedIssue,
  comments: readonly IssueComment[],
  opts: RenderTicketOpts,
): string {
  const sections: string[] = [];
  sections.push(`Repo is at: ${opts.worktreePath}`);
  sections.push(`Branch: ${opts.branch}`);
  sections.push("");
  sections.push(`Ticket: ${issue.identifier} — ${issue.title}`);
  sections.push("");
  sections.push("Description:");
  sections.push(issue.description ?? "(no description)");
  if (comments.length > 0) {
    sections.push("");
    sections.push(`Comments (${comments.length}, oldest first):`);
    const sorted = [...comments].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    for (const c of sorted) {
      sections.push(`  ${c.userName ?? "?"} (${c.createdAt}): ${c.body}`);
    }
  }
  sections.push("");
  sections.push("Make the change, commit, and call finish() when done.");
  return sections.join("\n");
}

interface ComposePrBodyArgs extends DeadlineOptions {
  issue: AssignedIssue;
  branch: string;
  summary: string | null;
  diff: string;
  commitLog: string;
  verificationReport: string;
}

async function composePrBody(
  deps: CodeHandlerDeps,
  args: ComposePrBodyArgs,
): Promise<string> {
  const system = composeSystemPrompt({
    taskInstructions: PR_BODY_TASK_INSTRUCTIONS,
  });
  const truncatedDiff =
    args.diff.length > 12_000
      ? args.diff.slice(0, 12_000) + "\n... (diff truncated)"
      : args.diff;
  const user = [
    `Ticket: ${args.issue.identifier} — ${args.issue.title}`,
    `Branch: ${args.branch}`,
    `Your finish summary: ${args.summary ?? "(none)"}`,
    "",
    "Commits:",
    args.commitLog,
    "",
    "Diff:",
    truncatedDiff,
    "",
    "Verification (from reviewer pass — append this verbatim as the ## Verification section):",
    args.verificationReport,
  ].join("\n");
  return await deps.glm.complete({
    system,
    user,
    temperature: 0.4,
    maxTokens: 1024,
    ...(args.deadlineMs !== undefined ? { deadlineMs: args.deadlineMs } : {}),
    ...(args.signal ? { signal: args.signal } : {}),
  });
}

interface ComposePrTitleArgs extends DeadlineOptions {
  issue: AssignedIssue;
  summary: string | null;
  diff: string;
}

async function composePrTitle(
  deps: CodeHandlerDeps,
  args: ComposePrTitleArgs,
): Promise<string> {
  const system = composeSystemPrompt({
    taskInstructions: PR_TITLE_TASK_INSTRUCTIONS,
  });
  // Heuristic for scope: take the first changed top-level src/ directory
  // from the diff if there is one, else leave it for the model to infer.
  const truncatedDiff =
    args.diff.length > 6000 ? args.diff.slice(0, 6000) + "\n... (truncated)" : args.diff;
  const user = [
    `Ticket: ${args.issue.identifier} — ${args.issue.title}`,
    `Your finish summary: ${args.summary ?? "(none)"}`,
    "",
    "Diff (truncated):",
    truncatedDiff,
  ].join("\n");
  const raw = await deps.glm.complete({
    system,
    user,
    temperature: 0.2,
    maxTokens: 128,
    ...(args.deadlineMs !== undefined ? { deadlineMs: args.deadlineMs } : {}),
    ...(args.signal ? { signal: args.signal } : {}),
  });
  return raw.trim().split("\n")[0]?.trim() || args.issue.title;
}

interface FixupContext {
  executor: Executor;
  system: string;
  budget: CodeBudget;
  checkWork: () => Promise<CheckOutcome>;
}

/**
 * Check the agent's last commit. If it fails, or work was left uncommitted, feed
 * that back to the agent for one fix-up cycle and check again. All stages share
 * the original deadline. Unsuccessful outcomes have already been escalated
 * before returning.
 */
async function ensurePostFinishCheckPasses(
  deps: CodeHandlerDeps,
  args: CodeHandlerArgs,
  ctx: FixupContext,
): Promise<CheckedCandidate | "blocked" | "check_failed"> {
  const checkCommand = selectedCheckCommand(deps);
  ctx.budget.throwIfExpired();
  const first = await ctx.checkWork();
  if (first.passed) return first;

  log.warn("post-finish check failed; running fix-up", {
    issue: args.issue.identifier,
    exitCode: first.result.exitCode,
    timedOut: first.result.timedOut,
    uncommitted: first.uncommitted.length,
  });

  const fixupTask = renderCheckFixupTask(first, checkCommand);
  const fixupResult = await runCodeAgentLoop(deps, {
    glm: deps.glm,
    executor: ctx.executor,
    systemPrompt: ctx.system,
    task: fixupTask,
    maxIterations: FIXUP_MAX_ITERATIONS,
    timeoutMs: deps.agentLoopTimeoutMs,
    deadlineMs: ctx.budget.deadlineMs,
    signal: ctx.budget.signal,
    temperature: 0.3,
    linear: deps.linear,
    currentIssue: {
      id: args.issue.id,
      identifier: args.issue.identifier,
      teamId: args.issue.teamId,
    },
    github: deps.github,
    defaultRepo: args.repo,
    finishGateCommand: checkCommand,
    ...(deps.cloudflare ? { cloudflare: deps.cloudflare } : {}),
  });
  log.info("fixup loop done", {
    issue: args.issue.identifier,
    status: fixupResult.status,
    iterations: fixupResult.iterations,
    inputTokens: fixupResult.inputTokens,
    outputTokens: fixupResult.outputTokens,
    cacheCreationTokens: fixupResult.cacheCreationTokens,
    cacheReadTokens: fixupResult.cacheReadTokens,
  });
  if (fixupResult.status === "blocked") {
    await escalateToReporter(deps, args, "blocked", fixupResult.summary);
    return "blocked";
  }
  ctx.budget.throwIfExpired();
  if (fixupResult.status === "timeout") throw new DeadlineExceededError();

  const second = await ctx.checkWork();
  if (second.passed) return second;

  log.warn("check still failing after fix-up; escalating", {
    issue: args.issue.identifier,
  });
  await postCheckFailureEscalation(deps, args, second);
  return "check_failed";
}

type FailedCheck = Extract<CheckOutcome, { passed: false }>;

/** At most 50 paths, indented as a markdown list. */
function listPaths(paths: readonly string[]): string {
  return [...paths.slice(0, 50).map(path => `- ${path}`), ...(paths.length > 50 ? [`- and ${paths.length - 50} more`] : [])].join("\n");
}

function renderCheckFixupTask(failed: FailedCheck, checkCommand: string): string {
  const uncommitted = failed.uncommitted.length === 0 ? "" : `These changes in your workspace are not in your last commit. Commit what belongs to the change and delete the rest:\n${listPaths(failed.uncommitted)}\n\n`;
  if (failed.result.exitCode === 0) {
    return `Your previous turn ended with finish(), and your last commit passes \`${checkCommand}\`, but you left work uncommitted. Only commits are published.\n\n${uncommitted}Then run \`${checkCommand}\` and call finish() again.`;
  }
  const combined = `${failed.result.stdout}\n${failed.result.stderr}`.trim();
  const truncated =
    combined.length > FIXUP_OUTPUT_BUDGET
      ? `${combined.slice(0, FIXUP_OUTPUT_BUDGET)}\n... (truncated)`
      : combined;
  return `${checkFixupTaskInstructions(checkCommand)}\n\n${uncommitted}Most recent \`${checkCommand}\` output, from a clean checkout of your last commit:\n\n\`\`\`\n${truncated}\n\`\`\``;
}

async function postCheckFailureEscalation(
  deps: CodeHandlerDeps,
  args: CodeHandlerArgs,
  failed: FailedCheck,
): Promise<void> {
  throwIfExpired(deps);
  const checkCommand = selectedCheckCommand(deps);
  const uncommitted = failed.uncommitted.length === 0 ? [] : ["", "not in my last commit:", listPaths(failed.uncommitted)];
  const tail = `${failed.result.stdout}\n${failed.result.stderr}`
    .trim()
    .split("\n")
    .slice(-25)
    .join("\n");
  const body = (failed.result.exitCode === 0
    ? [`i left work uncommitted, and still had after a fix-up pass. my last commit passes \`${checkCommand}\` without it, but i can't tell whether it's complete. bouncing — i'd want a human to look before i try again.`, ...uncommitted]
    : [
      `i thought i was done but \`${checkCommand}\` is still failing after a fix-up pass. bouncing — i'd want a human to look before i try again.`,
      ...uncommitted,
      "",
      "tail of the failure output:",
      "```",
      tail,
      "```",
    ]).join("\n");
  try {
    await deps.linear.postComment(args.issue.id, body);
  } catch (err) {
    log.warn("could not post check-failure escalation comment", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  await reassignToReporter(deps, args);
  setTerminalState(deps.db, args.issue.id, "escalated");
}

async function reassignToReporter(
  deps: CodeHandlerDeps,
  args: CodeHandlerArgs,
): Promise<void> {
  throwIfExpired(deps);
  if (args.issue.creatorId) {
    try {
      await deps.linear.reassign(args.issue.id, args.issue.creatorId);
    } catch (err) {
      log.warn("could not reassign", {
        issue: args.issue.identifier,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    try {
      await deps.linear.unassign(args.issue.id);
    } catch (err) {
      log.warn("could not unassign", {
        issue: args.issue.identifier,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

async function escalateToReporter(
  deps: CodeHandlerDeps,
  args: CodeHandlerArgs,
  reason: string,
  detail?: string | null,
): Promise<void> {
  throwIfExpired(deps);
  const messages: Record<string, string> = {
    branch_moved: "someone else changed my branch.",
    blocked: "i'm blocked and haven't verified this work. handing it back with the evidence below.",
    review_failed:
      "the reviewer couldn't complete after two attempts, so there's no review verdict for this revision. i've preserved the work and haven't opened a PR. handing it back for human review.",
    iteration_cap:
      "i hit the iteration cap on this one before getting to a clean stopping point. bouncing it back so a human can take a look.",
    timeout:
      "i ran out of time on this one. bouncing it back — happy to take another swing if someone can point me at the right approach.",
    no_finish:
      "the model returned without calling finish, which usually means it lost the thread. bouncing — i'd want a human to look before i try again.",
    error:
      "ran into an error i couldn't recover from. bouncing back to you.",
  };
  const body = [messages[reason] ?? `something went wrong (${reason}). bouncing back.`, detail]
    .filter(Boolean).join("\n\n");
  try {
    await deps.linear.postComment(args.issue.id, body);
  } catch (err) {
    log.warn("could not post escalation comment", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  await reassignToReporter(deps, args);
  setTerminalState(deps.db, args.issue.id, "escalated");
}

interface ReviewLoopCtx {
  /** The agent's workspace, for fix-ups only. */
  executor: Executor;
  baseRef: string;
  bareDir: string;
  /** The first commit to review. A fix-up replaces it with what `checkWork` returns. */
  checked: CheckedCandidate;
  checkWork: () => Promise<CheckOutcome>;
  primaryRunLog: readonly RunLogEntry[];
  reviewerGlm: GLMClient;
  fingerprint: string;
  budget: CodeBudget;
  assertCheckedArtifact?: () => Promise<void>;
  getHostCheck?: () => TrustedHostCheckReceipt;
}

type ReviewLoopOutcome =
  | { kind: "approved"; checked: CheckedCandidate; verificationReport: string }
  | { kind: "escalated"; status?: "blocked" | "check_failed" | "review_failed"; summary?: string };

async function runReviewLoop(
  deps: CodeHandlerDeps,
  args: CodeHandlerArgs,
  ctx: ReviewLoopCtx,
): Promise<ReviewLoopOutcome> {
  const checkCommand = selectedCheckCommand(deps);
  const verification = deps.verification;
  let checked = ctx.checked;
  let round = 0;
  let previousFindings: readonly { title: string; detail: string; bugClass: string }[] = [];
  let lastRunLog = ctx.primaryRunLog;

  while (round < deps.review.maxRounds) {
    ctx.budget.throwIfExpired();
    round++;
    await ctx.assertCheckedArtifact?.();
    const { commit, executor } = checked.candidate;
    const reviewExecutor: Executor = verification ? {
      ...executor,
      run: (command, options = {}) => verification.run(command, options,
        boundedOptions => executor.run(command, boundedOptions)),
    } : executor;
    const diff = await getDiff(ctx.bareDir, ctx.baseRef, commit, ctx.budget);
    const grepFn = async (pattern: string, glob?: string) =>
      executor.grep(pattern, glob);
    const untested = await findUntestedExports({ diff, grep: grepFn });
    const unwired = await findUnwiredIdentifiers({ diff, grep: grepFn });
    const precheck = [...untested, ...unwired];
    const underReview = `${await getCommitLog(ctx.bareDir, ctx.baseRef, commit, ctx.budget)}\n${diff}`;
    const ticket = {
      identifier: args.issue.identifier,
      title: args.issue.title,
      description: args.issue.description ?? null,
    };

    await ctx.assertCheckedArtifact?.();
    let outcome: ReviewerResult = await withCodingSpendRole(deps, args.issue.id, "review", () => runReviewer({
      db: deps.db,
      glm: ctx.reviewerGlm,
      executor: reviewExecutor,
      ticket,
      issueLinearId: args.issue.id,
      fingerprint: ctx.fingerprint,
      round,
      diff: underReview,
      runLog: lastRunLog,
      ...(ctx.getHostCheck ? { hostCheck: ctx.getHostCheck() } : {}),
      precheckFindings: precheck,
      previousFindings,
      worktreePath: executor.workspaceRoot,
      iterationCap: deps.review.iterationCap,
      timeoutMs: deps.review.timeoutMs,
      deadlineMs: ctx.budget.deadlineMs,
      signal: ctx.budget.signal,
    }));

    ctx.budget.throwIfExpired();
    await ctx.assertCheckedArtifact?.();

    if (outcome.kind === "failed") {
      const firstReason = outcome.reason;
      log.warn("reviewer pass failed; retrying once", {
        issue: args.issue.identifier,
        round,
        reason: outcome.reason,
      });
      outcome = await withCodingSpendRole(deps, args.issue.id, "review", () => runReviewer({
        db: deps.db,
        glm: ctx.reviewerGlm,
        executor: reviewExecutor,
        ticket,
        issueLinearId: args.issue.id,
        fingerprint: ctx.fingerprint,
        round,
        diff: underReview,
        runLog: lastRunLog,
        ...(ctx.getHostCheck ? { hostCheck: ctx.getHostCheck() } : {}),
        precheckFindings: precheck,
        previousFindings,
        worktreePath: executor.workspaceRoot,
        iterationCap: deps.review.iterationCap,
        timeoutMs: deps.review.timeoutMs,
        deadlineMs: ctx.budget.deadlineMs,
        signal: ctx.budget.signal,
      }));
      ctx.budget.throwIfExpired();
      await ctx.assertCheckedArtifact?.();
      if (outcome.kind === "failed") {
        recordEvent(deps.db, {
          eventType: "review_failed",
          ticketLinearId: args.issue.id,
          payload: {
            round,
            reason: outcome.reason,
            firstReason,
            attempts: 2,
            failureClass: "review_unavailable",
          },
        });
        log.warn("reviewer unavailable after two attempts; escalating without publication", {
          issue: args.issue.identifier,
          round,
        });
        // A failed reviewer supplied no verdict. Preserve the work for a human;
        // do not invent findings or send the primary into another repair loop.
        markReviewPassEscalated(deps.db, {
          issueLinearId: args.issue.id,
          fingerprint: ctx.fingerprint,
          round,
        });
        await escalateToReporter(deps, args, "review_failed");
        return {
          kind: "escalated",
          status: "review_failed",
          summary: "Review unavailable after two failed attempts for this revision; human review is required before publication.",
        };
      }
    }

    recordEvent(deps.db, {
      eventType: "review_decision",
      ticketLinearId: args.issue.id,
      payload: {
        round,
        verdict: outcome.review.verdict,
        finding_count: outcome.review.findings.length,
      },
    });

    if (outcome.review.verdict === "approve") {
      const report = outcome.review.verificationReport.trim();
      return {
        kind: "approved",
        checked,
        verificationReport:
          report.length > 0
            ? outcome.review.verificationReport
            : "(no verification report — reviewer approved without findings)",
      };
    }

    // changes_needed
    if (round >= deps.review.maxRounds) {
      const body = synthesizeReviewRejectedBody({
        finalFindings: outcome.review.findings.map((f) => ({
          title: f.title,
          bugClass: f.bugClass,
        })),
        rounds: deps.review.maxRounds,
      });
      try {
        await deps.linear.postComment(args.issue.id, body);
      } catch (err) {
        log.warn("could not post review-rejected escalation comment", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      await reassignToReporter(deps, args);
      setTerminalState(deps.db, args.issue.id, "escalated");
      markReviewPassEscalated(deps.db, {
        issueLinearId: args.issue.id,
        fingerprint: ctx.fingerprint,
        round,
      });
      return { kind: "escalated" };
    }

    // Re-run the primary with findings as a fixup task.
    const fixupTask = renderReviewerFixupTask(outcome.review.findings, checkCommand);
    const primarySystem = composeSystemPrompt({
      taskInstructions: codeTaskInstructions(checkCommand),
    });
    const fixup = await runCodeAgentLoop(deps, {
      glm: deps.glm,
      executor: ctx.executor,
      systemPrompt: primarySystem,
      task: fixupTask,
      maxIterations: FIXUP_MAX_ITERATIONS,
      timeoutMs: deps.agentLoopTimeoutMs,
      deadlineMs: ctx.budget.deadlineMs,
      signal: ctx.budget.signal,
      temperature: 0.3,
      linear: deps.linear,
      currentIssue: {
        id: args.issue.id,
        identifier: args.issue.identifier,
        teamId: args.issue.teamId,
      },
      github: deps.github,
      defaultRepo: args.repo,
      finishGateCommand: checkCommand,
      ...(deps.cloudflare ? { cloudflare: deps.cloudflare } : {}),
    });
    log.info("reviewer-driven fixup loop done", {
      issue: args.issue.identifier,
      round,
      status: fixup.status,
      iterations: fixup.iterations,
    });
    if (fixup.status === "blocked") {
      await escalateToReporter(deps, args, "blocked", fixup.summary);
      return { kind: "escalated", status: "blocked" };
    }
    ctx.budget.throwIfExpired();
    if (fixup.status === "timeout") throw new DeadlineExceededError();
    lastRunLog = fixup.runLog;
    previousFindings = outcome.review.findings.map((f) => ({
      title: f.title,
      detail: f.detail,
      bugClass: f.bugClass,
    }));
    const next = await ensurePostFinishCheckPasses(deps, args, {
      executor: ctx.executor,
      system: primarySystem,
      budget: ctx.budget,
      checkWork: ctx.checkWork,
    });
    if (typeof next === "string") return { kind: "escalated", status: next };
    checked = next;
  }
  return { kind: "escalated" };
}

function renderReviewerFixupTask(
  findings: readonly { title: string; detail: string; bugClass: string }[],
  checkCommand: string,
): string {
  const lines = [
    "A reviewer agent looked at your work and found blocking issues. Fix each one, commit, then call finish() again.",
    "",
    "Rules:",
    `- Run \`${checkCommand}\` before finish.`,
    "- Address each finding directly. If you disagree with one, fix it anyway and explain in your finish summary.",
    "- Don't refactor unrelated code.",
    "",
    "Findings:",
  ];
  for (const f of findings) {
    lines.push(`- [${f.bugClass}] ${f.title}`);
    lines.push(`  ${f.detail}`);
  }
  return lines.join("\n");
}
