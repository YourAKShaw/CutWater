// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * Runs the repository policy against local changes or a pull request, and
 * keeps the local record of which policy a task started with. The record is
 * written by the agent's machine, so it is a note, not proof.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkDependencies, isDependencyFile, type RuleResult } from "./dependencies.ts";
import { CutwaterError, EXIT } from "./errors.ts";
import { ghJson, git, type ExecContext } from "./exec.ts";
import { readText, writeTextDurable } from "./fsutil.ts";
import {
  diffPolicies,
  lineageProblem,
  resolvePolicy,
  type Policy,
  type PolicyDiff,
  type PolicySnapshot,
} from "./policy.ts";

export type PolicyStatus =
  "NOT_CONFIGURED" | "PASS" | "BLOCKED" | "STALE_POLICY" | "UNSUPPORTED" | "UNKNOWN" | "UNENFORCED";

export const POLICY_EXIT: Record<PolicyStatus, number> = {
  NOT_CONFIGURED: EXIT.OK,
  PASS: EXIT.OK,
  BLOCKED: EXIT.CONFLICT,
  STALE_POLICY: EXIT.CONFLICT,
  UNSUPPORTED: EXIT.AUTH,
  UNENFORCED: EXIT.AUTH,
  UNKNOWN: EXIT.REMOTE,
};

export interface PolicyEvidence {
  status: PolicyStatus;
  enforcement: "local" | "advisory";
  repository: string;
  issue: number | null;
  pr: number | null;
  baseSha: string | null;
  headSha: string | null;
  policy: Omit<PolicySnapshot, "policy"> | null;
  revision: number | null;
  ruleResults: RuleResult[];
  remediation: string;
}

// ── the run record ───────────────────────────────────────────────────────────

export interface RunEvent {
  type: "pinned" | "refreshed";
  at: string;
  policyCommitSha: string;
  policySha256: string;
  policy: Policy;
}

/** Append-only: a refresh adds an event and never rewrites the pin. */
export interface PolicyRun {
  version: 1;
  runId: string;
  repository: string;
  issue: number;
  events: RunEvent[];
}

async function runPath(ctx: ExecContext, issue: number): Promise<string> {
  const common = await git(ctx, ["rev-parse", "--git-common-dir"]);
  return join(resolve(ctx.cwd, common.stdout.trim()), "cutwater", "runs", `policy-${issue}.json`);
}

export async function readRun(
  ctx: ExecContext,
  repo: string,
  issue: number,
): Promise<PolicyRun | null> {
  const path = await runPath(ctx, issue);
  const text = readText(path);
  if (text === null) return null;
  try {
    const run = JSON.parse(text) as PolicyRun;
    if (
      run.version === 1 &&
      run.repository === repo &&
      run.issue === issue &&
      run.events.length > 0
    )
      return run;
  } catch {
    // Reported below: a damaged record must not look like a missing one.
  }
  throw new CutwaterError(
    "VALIDATION",
    `The policy record ${path} is damaged; remove it and pin again`,
  );
}

const eventOf = (type: RunEvent["type"], snapshot: PolicySnapshot, at: string): RunEvent => ({
  ...{ type, at },
  policyCommitSha: snapshot.policyCommitSha,
  policySha256: snapshot.policySha256,
  policy: snapshot.policy,
});

/** Start a record, or add a refresh to it. The caller has compared the policies. */
export async function recordRun(
  ctx: ExecContext,
  repo: string,
  issue: number,
  run: PolicyRun | null,
  snapshot: PolicySnapshot,
  now: string,
): Promise<PolicyRun> {
  const next: PolicyRun = {
    ...{ version: 1, runId: run?.runId ?? randomUUID(), repository: repo, issue },
    events: [...(run?.events ?? []), eventOf(run ? "refreshed" : "pinned", snapshot, now)],
  };
  if (ctx.dryRun) return next;
  writeTextDurable(await runPath(ctx, issue), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export interface Staleness {
  pinned: RunEvent;
  diff: PolicyDiff;
  /** Set when the new policy must be fixed by a maintainer before a refresh. */
  problem: string | null;
}

export function stalenessOf(run: PolicyRun | null, snapshot: PolicySnapshot): Staleness | null {
  const pinned = run?.events.at(-1);
  if (pinned === undefined || pinned.policySha256 === snapshot.policySha256) return null;
  return {
    pinned,
    diff: diffPolicies(pinned.policy, snapshot.policy),
    problem: lineageProblem(pinned.policy, snapshot.policy),
  };
}

// ── the two versions to compare ──────────────────────────────────────────────

interface Versions {
  base: Map<string, Buffer>;
  head: Map<string, Buffer>;
  baseSha: string;
  headSha: string | null;
}

/** git prints file contents as text here, so a file that is not UTF-8 fails the strict parser. */
async function localVersions(ctx: ExecContext, root: string, branch: string): Promise<Versions> {
  const mergeBase = await git(ctx, ["merge-base", "HEAD", `refs/remotes/origin/${branch}`], {
    allowFailure: true,
  });
  if (mergeBase.code !== 0)
    throw new CutwaterError("NOT_FOUND", `no common commit with origin/${branch}; fetch it first`);
  const baseSha = mergeBase.stdout.trim();
  const split = (output: string) => output.split("\0").filter((path) => isDependencyFile(path));
  const [tracked, present] = await Promise.all([
    git(ctx, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", baseSha]),
    git(ctx, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--full-name", ":/"]),
  ]);
  const base = new Map<string, Buffer>();
  for (const path of split(tracked.stdout))
    base.set(
      path,
      Buffer.from((await git(ctx, ["cat-file", "blob", `${baseSha}:${path}`])).stdout),
    );
  const head = new Map<string, Buffer>();
  for (const path of split(present.stdout)) {
    const file = join(root, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (!stat.isFile()) throw new CutwaterError("VALIDATION", `${path} is not a regular file`);
    head.set(path, readFileSync(file));
  }
  const headSha = (await git(ctx, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
  return { base, head, baseSha, headSha };
}

async function treeFiles(
  ctx: ExecContext,
  repo: string,
  sha: string,
): Promise<Map<string, Buffer>> {
  const tree = await ghJson<{
    truncated: boolean;
    tree: { path: string; mode: string; type: string; sha: string }[];
  }>(ctx, ["api", `repos/${repo}/git/trees/${sha}?recursive=1`]);
  if (tree.truncated)
    throw new CutwaterError("REMOTE", "the repository is too large to list its package.json files");
  const files = new Map<string, Buffer>();
  for (const entry of tree.tree.filter((item) => isDependencyFile(item.path))) {
    if (entry.type !== "blob" || entry.mode === "120000")
      throw new CutwaterError("VALIDATION", `${entry.path} is not a regular file`);
    const blob = await ghJson<{ content: string; encoding: string }>(ctx, [
      ...["api", `repos/${repo}/git/blobs/${entry.sha}`],
    ]);
    if (blob.encoding !== "base64")
      throw new CutwaterError("REMOTE", `${entry.path} is unreadable`);
    files.set(entry.path, Buffer.from(blob.content, "base64"));
  }
  return files;
}

// ── verdicts ─────────────────────────────────────────────────────────────────

const REMEDY: Record<PolicyStatus, string> = {
  NOT_CONFIGURED: "This repository has no policy, so nothing was checked.",
  PASS: "Every rule was checked. This is advisory: GitHub does not block a merge because of it.",
  BLOCKED:
    "Take the change out, or ask a maintainer to change the policy on the default branch. A policy edit in this branch does not count.",
  STALE_POLICY: "Run `cw policy refresh --issue N` and check the work again.",
  UNSUPPORTED: "This version cannot check that. It is not a pass.",
  UNKNOWN: "Not everything could be read. It is not a pass.",
  UNENFORCED:
    "Strict mode needs a verifier outside the agent's control and a required check; neither exists yet.",
};

type Target = Pick<PolicyEvidence, "repository" | "issue" | "pr" | "enforcement">;

export function evidence(
  target: Target,
  status: PolicyStatus,
  snapshot: PolicySnapshot | null,
  extra: Partial<PolicyEvidence> = {},
): PolicyEvidence {
  const { policy, ...identity } = snapshot ?? { policy: null };
  return {
    status,
    ...target,
    ...{ baseSha: null, headSha: null, ruleResults: [], remediation: REMEDY[status] },
    policy: snapshot === null ? null : (identity as Omit<PolicySnapshot, "policy">),
    revision: policy?.revision ?? null,
    ...extra,
  };
}

function evaluate(target: Target, snapshot: PolicySnapshot, versions: Versions): PolicyEvidence {
  const ruleResults = snapshot.policy.rules.map((rule) =>
    checkDependencies(rule, versions.base, versions.head),
  );
  const order = ["BLOCKED", "UNKNOWN", "UNSUPPORTED"] as const;
  const status = order.find((s) => ruleResults.some((rule) => rule.status === s)) ?? "PASS";
  const { baseSha, headSha } = versions;
  return evidence(target, status, snapshot, { ruleResults, baseSha, headSha });
}

/** Trouble becomes UNKNOWN, with the reason; it never reads as a pass. */
export async function orUnknownPolicy(
  target: Target,
  check: () => Promise<PolicyEvidence>,
): Promise<PolicyEvidence> {
  try {
    return await check();
  } catch (error) {
    if (!(error instanceof CutwaterError) || error.code === "USAGE" || error.code === "AUTH")
      throw error;
    return evidence(target, "UNKNOWN", null, {
      remediation: `${error.message}. ${REMEDY.UNKNOWN}`,
    });
  }
}

export async function checkLocalPolicy(
  ctx: ExecContext,
  opts: { repo: string; issue: number; branch: string; root: string },
): Promise<PolicyEvidence> {
  const target: Target = {
    ...{ repository: opts.repo, issue: opts.issue, pr: null, enforcement: "local" },
  };
  const snapshot = await resolvePolicy(ctx, opts.repo, opts.branch);
  const run = await readRun(ctx, opts.repo, opts.issue);
  if (snapshot === null)
    return run === null
      ? evidence(target, "NOT_CONFIGURED", null)
      : evidence(target, "UNKNOWN", null, {
          remediation:
            "The task started with a policy that is gone from the default branch; ask the maintainer.",
        });
  if (run === null)
    return evidence(target, "STALE_POLICY", snapshot, {
      remediation: `No policy is pinned for this task: run \`cw policy pin --issue ${opts.issue}\` first.`,
    });
  if (stalenessOf(run, snapshot) !== null) return evidence(target, "STALE_POLICY", snapshot);
  return evaluate(target, snapshot, await localVersions(ctx, opts.root, opts.branch));
}

interface Pull {
  head: { sha: string };
  base: { sha: string; ref: string };
}

/** Judge a pull request from GitHub's data alone; nothing the author wrote about it is used. */
export async function checkPullPolicy(
  ctx: ExecContext,
  repo: string,
  pr: number,
  branch: string,
): Promise<PolicyEvidence> {
  const target: Target = { repository: repo, issue: null, pr, enforcement: "advisory" };
  const read = () => ghJson<Pull>(ctx, ["api", `repos/${repo}/pulls/${pr}`]);
  const [pull, snapshot] = await Promise.all([read(), resolvePolicy(ctx, repo, branch)]);
  if (snapshot === null) return evidence(target, "NOT_CONFIGURED", null);
  // Compared with where the branch started, so changes on the base are not blamed on the PR.
  const compare = await ghJson<{ merge_base_commit: { sha: string } }>(ctx, [
    ...["api", `repos/${repo}/compare/${pull.base.sha}...${pull.head.sha}?per_page=1`],
  ]);
  const baseSha = compare.merge_base_commit.sha;
  const [base, head] = await Promise.all([
    treeFiles(ctx, repo, baseSha),
    treeFiles(ctx, repo, pull.head.sha),
  ]);
  const result = evaluate(target, snapshot, { base, head, baseSha, headSha: pull.head.sha });
  const [after, policyAfter] = await Promise.all([read(), resolvePolicy(ctx, repo, branch)]);
  if (policyAfter?.policySha256 !== snapshot.policySha256)
    return {
      ...result,
      status: "STALE_POLICY",
      remediation: "The policy changed during the check; run it again.",
    };
  if (after.head.sha !== pull.head.sha || after.base.sha !== pull.base.sha)
    return {
      ...result,
      status: "UNKNOWN",
      remediation: "The PR changed during the check; run it again.",
    };
  return result;
}
