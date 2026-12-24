import type { AssignedIssue, LinearAdapter } from "../adapters/linear.ts";
import { BranchMovedError, type HistoryRewrittenError } from "../git.ts";
import { log } from "../logger.ts";

/** Say on the ticket that a follow-up was not pushed, because the push would have replaced commits on the PR's branch. */
export async function reportNotPushed(
  linear: LinearAdapter,
  args: { issue: AssignedIssue; repo: string; prNumber: number },
  reason: BranchMovedError | HistoryRewrittenError,
): Promise<void> {
  log.warn("follow-up not pushed", { issue: args.issue.identifier, pr: args.prNumber, error: reason.message });
  const pr = `https://github.com/${args.repo}/pull/${args.prNumber}`;
  const body = reason instanceof BranchMovedError
    ? `\`${reason.branch}\` changed while i was working on ${pr}, so i didn't push my commit over it. if there's still something to do, i'll start again from the branch as it is now.`
    : `my change for ${pr} would have replaced commits that were already on \`${reason.branch}\`, so i didn't push it. the branch is as it was.`;
  try {
    await linear.postComment(args.issue.id, body);
  } catch (err) {
    log.warn("could not post not-pushed comment", { issue: args.issue.identifier, error: err instanceof Error ? err.message : String(err) });
  }
}
