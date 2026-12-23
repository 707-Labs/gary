import type { AssignedIssue, LinearAdapter } from "../adapters/linear.ts";
import type { BranchMovedError } from "../git.ts";
import { log } from "../logger.ts";

/** Say on the ticket that a follow-up was not pushed, because the PR's branch changed while Gary worked on it. */
export async function reportBranchMoved(
  linear: LinearAdapter,
  args: { issue: AssignedIssue; repo: string; prNumber: number },
  moved: BranchMovedError,
): Promise<void> {
  log.warn("branch changed during the run; not pushing", { issue: args.issue.identifier, pr: args.prNumber, error: moved.message });
  const body = `\`${moved.branch}\` changed while i was working on https://github.com/${args.repo}/pull/${args.prNumber}, so i didn't push my commit over it. if there's still something to do, i'll start again from the branch as it is now.`;
  try {
    await linear.postComment(args.issue.id, body);
  } catch (err) {
    log.warn("could not post branch-moved comment", { issue: args.issue.identifier, error: err instanceof Error ? err.message : String(err) });
  }
}
