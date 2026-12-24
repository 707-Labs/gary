import { describe, expect, it, beforeEach, mock } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type Anthropic from "@anthropic-ai/sdk";
import type { GLMClient } from "../src/adapters/glm.ts";
import type { ExecResult, Executor, GrepMatch } from "../src/executors/index.ts";
import { runReviewer } from "../src/review/runner.ts";

const SCHEMA_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../src/state/schema.sql");

function freshDb(): Database {
  const db = new Database(":memory:", { create: true, strict: true });
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(readFileSync(SCHEMA_PATH, "utf8"));
  db.query("INSERT INTO tickets (linear_id, identifier) VALUES ('issue-1', 'ERT-1')").run();
  return db;
}

function fakeExecutor(): Executor {
  return {
    workspaceRoot: "/tmp/fake",
    async readFile() { return ""; },
    async writeFile() {},
    async listFiles(): Promise<string[]> { return []; },
    async grep(): Promise<GrepMatch[]> { return []; },
    async run(): Promise<ExecResult> { return { stdout: "", stderr: "", exitCode: 0, timedOut: false }; },
  };
}

const STANDARD_USAGE = {
  input_tokens: 100, output_tokens: 50,
  cache_creation_input_tokens: null, cache_read_input_tokens: null,
} as unknown as Anthropic.Usage;

function approveTurn(): Anthropic.Message {
  return {
    id: "m", type: "message", role: "assistant", model: "fake",
    content: [{
      type: "tool_use", id: "tu_1", name: "submit_review",
      input: {
        verdict: "approve", findings: [], advisory_notes: [],
        verification_report: "## Verification\n\n- read the diff\n- nothing concerning",
      },
    }],
    stop_reason: "tool_use", stop_sequence: null, usage: STANDARD_USAGE,
  } as Anthropic.Message;
}

function changesNeededTurn(): Anthropic.Message {
  return {
    id: "m", type: "message", role: "assistant", model: "fake",
    content: [{
      type: "tool_use", id: "tu_1", name: "submit_review",
      input: {
        verdict: "changes_needed",
        findings: [{ title: "missing receiver", detail: "no consumer", bug_class: "half_wired" }],
        advisory_notes: [],
        verification_report: "found unwired param",
      },
    }],
    stop_reason: "tool_use", stop_sequence: null, usage: STANDARD_USAGE,
  } as Anthropic.Message;
}

function fakeGlm(turns: Array<() => Anthropic.Message>): GLMClient {
  let i = 0;
  return {
    async createMessage(): Promise<Anthropic.Message> {
      const make = turns[i++];
      if (!make) throw new Error("no scripted turn");
      return make();
    },
    chain: {
      providers: [{ name: "openrouter", model: "deepseek/deepseek-v4.1-flash" } as never],
      active: () => ({ name: "openrouter", model: "deepseek/deepseek-v4.1-flash" }) as never,
      allArmed: () => false,
      earliestReset: () => null,
    },
  } as unknown as GLMClient;
}

describe("runReviewer", () => {
  let db: Database;
  beforeEach(() => { db = freshDb(); });

  it("returns approve verdict and persists a row", async () => {
    const result = await runReviewer({
      db, glm: fakeGlm([approveTurn]), executor: fakeExecutor(),
      ticket: { identifier: "ERT-1", title: "t", description: null },
      issueLinearId: "issue-1", fingerprint: "fp-1", round: 1,
      diff: "diff", runLog: [], precheckFindings: [], previousFindings: [],
      worktreePath: "/tmp/wt", iterationCap: 5, timeoutMs: 60_000,
    });
    expect(result.kind).toBe("verdict");
    if (result.kind === "verdict") expect(result.review.verdict).toBe("approve");
    const row = db.query<{ verdict: string; round: number }, []>(
      "SELECT verdict, round FROM review_passes ORDER BY id DESC LIMIT 1"
    ).get();
    expect(row!.verdict).toBe("approve");
    expect(row!.round).toBe(1);
  });

  it("forwards a trusted exact-artifact host receipt without running the gate again", async () => {
    const hostCheck = { command: "bun run ci:full", exitCode: 0 as const, timedOut: false as const,
      exactArtifact: { headSha: "a".repeat(40), baseSha: "b".repeat(40), treeSha: "c".repeat(40), worktreeClean: true as const } };
    const glm = fakeGlm([approveTurn]);
    const createMessage = mock<GLMClient["createMessage"]>(async args => {
      expect(JSON.stringify(args.messages)).toContain("trusted host verification");
      expect(JSON.stringify(args.messages)).toContain(hostCheck.exactArtifact.headSha);
      expect(JSON.stringify(args.messages)).toContain("bun run ci:full");
      expect(args.system).toContain("never claim you ran the host command yourself");
      return approveTurn();
    });
    glm.createMessage = createMessage;
    const executor = fakeExecutor();
    const run = mock<Executor["run"]>(async () => { throw new Error("Unexpected duplicate full gate"); });
    executor.run = run;
    const result = await runReviewer({ db, glm, executor, hostCheck,
      ticket: { identifier: "ERT-1", title: "t", description: null }, issueLinearId: "issue-1", fingerprint: "fp-1", round: 1,
      diff: "diff", runLog: [], precheckFindings: [], previousFindings: [], worktreePath: "/tmp/wt", iterationCap: 6, timeoutMs: 180_000 });
    expect(result.kind).toBe("verdict");
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });

  it("returns changes_needed and persists with finding count", async () => {
    const result = await runReviewer({
      db, glm: fakeGlm([changesNeededTurn]), executor: fakeExecutor(),
      ticket: { identifier: "ERT-1", title: "t", description: null },
      issueLinearId: "issue-1", fingerprint: "fp-1", round: 2,
      diff: "diff", runLog: [], precheckFindings: [], previousFindings: [],
      worktreePath: "/tmp/wt", iterationCap: 5, timeoutMs: 60_000,
    });
    expect(result.kind).toBe("verdict");
    if (result.kind === "verdict") {
      expect(result.review.verdict).toBe("changes_needed");
      expect(result.review.findings.length).toBe(1);
    }
    const row = db.query<{ verdict: string; finding_count: number }, []>(
      "SELECT verdict, finding_count FROM review_passes ORDER BY id DESC LIMIT 1"
    ).get();
    expect(row!.verdict).toBe("changes_needed");
    expect(row!.finding_count).toBe(1);
  });

  it("returns kind=failed and persists when the agent loop times out", async () => {
    const glm = {
      async createMessage(): Promise<Anthropic.Message> {
        await new Promise((r) => setTimeout(r, 200));
        return approveTurn();
      },
      chain: {
        providers: [{ name: "openrouter", model: "deepseek/deepseek-v4.1-flash" } as never],
        active: () => ({ name: "openrouter", model: "deepseek/deepseek-v4.1-flash" }) as never,
        allArmed: () => false, earliestReset: () => null,
      },
    } as unknown as GLMClient;
    const result = await runReviewer({
      db, glm, executor: fakeExecutor(),
      ticket: { identifier: "ERT-1", title: "t", description: null },
      issueLinearId: "issue-1", fingerprint: "fp-1", round: 1,
      diff: "diff", runLog: [], precheckFindings: [], previousFindings: [],
      worktreePath: "/tmp/wt", iterationCap: 5, timeoutMs: 50,
    });
    expect(result.kind).toBe("failed");
    const row = db.query<{ verdict: string }, []>(
      "SELECT verdict FROM review_passes ORDER BY id DESC LIMIT 1"
    ).get();
    expect(row!.verdict).toBe("failed");
  });

  describe("a diff too long for one message", () => {
    const call = (name: string, input: unknown) => ({ type: "tool_use" as const, id: `${name}-${JSON.stringify(input)}`, name, input });
    const submit = (approveTurn().content[0] as Anthropic.ToolUseBlock).input;
    const turn = (...calls: ReturnType<typeof call>[]) => (): Anthropic.Message => ({ ...approveTurn(), content: calls } as Anthropic.Message);
    const long = `diff --git a/a.ts b/a.ts\n${"+const ordinary = 1;\n".repeat(3500)}diff --git a/z.ts b/z.ts\n+LAST_FILE\n`;
    /** Runs the reviewer and returns what each model call was sent. */
    const review = async (diff: string, turns: Array<() => Anthropic.Message>) => {
      const sent: string[] = [], tools: string[][] = []; const glm = fakeGlm(turns), next = glm.createMessage.bind(glm);
      glm.createMessage = async (args, budget) => {
        sent.push(JSON.stringify(args.messages)); tools.push((args.tools ?? []).map(tool => (tool as { name: string }).name)); return next(args, budget);
      };
      const result = await runReviewer({ db, glm, executor: fakeExecutor(), ticket: { identifier: "ERT-1", title: "t", description: null },
        issueLinearId: "issue-1", fingerprint: "fp-1", round: 1, diff, runLog: [], precheckFindings: [], previousFindings: [],
        worktreePath: "/tmp/wt", iterationCap: turns.length, timeoutMs: 60_000 });
      return { result, sent, tools };
    };

    it("cannot be approved before the reviewer was sent all of it", async () => {
      const { result, sent } = await review(long, [
        turn(call("submit_review", submit)),
        // Asking for the rest and approving in one turn is approving unseen.
        turn(call("read_diff", { part: 2 }), call("read_diff", { part: 3 }), call("submit_review", submit)),
        turn(call("submit_review", submit)),
      ]);
      expect(sent).toHaveLength(3); expect(result.kind).toBe("verdict");
      expect(sent[0]).toContain("part 1 of 3"); expect(sent[0]).not.toContain("LAST_FILE");
      expect(sent[1]).toContain("not read part 2, 3 of the diff"); expect(sent[2]).toContain("LAST_FILE");
      expect(sent[2]!.split("+const ordinary = 1;")).toHaveLength(3501);
    });

    it("is not approved when the reviewer never reads the rest", async () => {
      const { result } = await review(long, [turn(call("submit_review", submit)), turn(call("submit_review", submit))]);
      expect(result).toEqual({ kind: "failed", reason: "iteration_cap" });
    });

    it("can be rejected from the first part", async () => {
      const { result, sent } = await review(long, [changesNeededTurn]);
      expect(sent).toHaveLength(1); expect(result).toMatchObject({ kind: "verdict", review: { verdict: "changes_needed" } });
    });

    it("loses nothing when single lines are longer than a part", async () => {
      const lines = `+${"a".repeat(29_998)}\u{1F600}${"b".repeat(50_000)}\n+END\n`;
      const { result, sent } = await review(lines, [turn(...[2, 3, 4].map(part => call("read_diff", { part }))), turn(call("submit_review", submit))]);
      expect(result.kind).toBe("verdict"); expect(sent[1]).toContain("+END"); expect(sent[1]).toContain("\u{1F600}");
      expect(sent[1]!.match(/a{100,}/g)!.join("")).toHaveLength(29_998); expect(sent[1]!.match(/b{100,}/g)!.join("")).toHaveLength(50_000);
    });

    it("changes nothing for a short diff", async () => {
      const { result, sent, tools } = await review("+short\n", [approveTurn]);
      expect(result.kind).toBe("verdict"); expect(tools[0]).not.toContain("read_diff"); expect(sent[0]).not.toContain("part 1");
    });
  });

  it("returns kind=failed when the agent doesn't call submit_review", async () => {
    const noSubmitTurn = (): Anthropic.Message => ({
      id: "m", type: "message", role: "assistant", model: "fake",
      content: [{ type: "text", text: "I refuse" }],
      stop_reason: "end_turn", stop_sequence: null, usage: STANDARD_USAGE,
    } as Anthropic.Message);
    const result = await runReviewer({
      db, glm: fakeGlm([noSubmitTurn]), executor: fakeExecutor(),
      ticket: { identifier: "ERT-1", title: "t", description: null },
      issueLinearId: "issue-1", fingerprint: "fp-1", round: 1,
      diff: "diff", runLog: [], precheckFindings: [], previousFindings: [],
      worktreePath: "/tmp/wt", iterationCap: 5, timeoutMs: 60_000,
    });
    expect(result.kind).toBe("failed");
  });
});
