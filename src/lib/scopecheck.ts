// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * Compares changed files with the approved scope of an issue (ADR 0015).
 * Default-deny: a path passes only when an approved rule names it, and
 * anything that could not be read or proven is never PASS.
 */
import { localChanges, kindOf, type ChangedPath, type ChangeSet } from "./changedpaths.ts";
import { CutwaterError, EXIT } from "./errors.ts";
import { ghJson, type ExecContext } from "./exec.ts";
import { matches, pathProblem, sensitiveReason } from "./pathrules.ts";
import {
  loadApprovals,
  trustedApprovers,
  type ApprovalState,
  type Approver,
} from "./scopepolicy.ts";

export type ScopeVerdict =
  "PASS" | "BLOCKED" | "UNDECLARED" | "PENDING_APPROVAL" | "STALE" | "UNKNOWN" | "UNSUPPORTED";

export const SCOPE_EXIT: Record<ScopeVerdict, number> = {
  PASS: EXIT.OK,
  UNDECLARED: EXIT.NEEDS_CONFIRMATION,
  PENDING_APPROVAL: EXIT.NEEDS_CONFIRMATION,
  BLOCKED: EXIT.CONFLICT,
  STALE: EXIT.CONFLICT,
  UNKNOWN: EXIT.REMOTE,
  UNSUPPORTED: EXIT.AUTH,
};

export interface JudgedPath extends ChangedPath {
  allowed: boolean;
  /** The rule that admitted it, or null. */
  rule: string | null;
  reason: string;
}

export interface ScopeResult {
  schemaVersion: 1;
  verdict: ScopeVerdict;
  /** What stands behind the verdict. No level here makes GitHub block a merge. */
  enforcement: "local" | "advisory";
  repo: string;
  issue: number | null;
  pr: number | null;
  baseSha: string | null;
  headSha: string | null;
  revision: number | null;
  policySha256: string | null;
  approvalCommentId: number | null;
  complete: boolean;
  paths: JudgedPath[];
  notes: string[];
  nextAction: string;
}

/** Pure: may this change happen under these rules? */
export function judgePath(
  change: ChangedPath,
  policy: { allow: { pattern: string }[]; sensitiveExceptions: { path: string }[] },
): JudgedPath {
  const answer = (allowed: boolean, rule: string | null, reason: string): JudgedPath => ({
    ...change,
    ...{ allowed, rule, reason },
  });
  let rule: string | null = null;
  // A rename touches two places, so both must be approved.
  for (const path of [change.previousPath, change.path]) {
    if (path === undefined) continue;
    const problem = pathProblem(path);
    if (problem !== null) return answer(false, null, `${JSON.stringify(path)} ${problem}`);
    const exact = policy.sensitiveExceptions.find((entry) => entry.path === path);
    if (exact !== undefined) {
      rule = exact.path;
      continue;
    }
    const why =
      sensitiveReason(path) ?? (change.kind === "regular" ? null : `it is a ${change.kind}`);
    if (why !== null)
      return answer(false, null, `${path} is sensitive (${why}) and needs its own approval`);
    const match = policy.allow.find((entry) => matches(entry.pattern, path));
    if (match === undefined) return answer(false, null, `${path} is outside the approved scope`);
    rule = match.pattern;
  }
  if (change.operation === "unknown") return answer(false, rule, "git reports an unknown change");
  return answer(true, rule, "approved");
}

export function judgeScope(
  target: Pick<ScopeResult, "repo" | "issue" | "pr" | "enforcement">,
  changes: ChangeSet,
  approvals: ApprovalState,
  proposedDigest: string | null = null,
): ScopeResult {
  const current = approvals.chain.at(-1) ?? null;
  const paths = changes.changed.map((change) =>
    judgePath(change, current?.policy ?? { allow: [], sensitiveExceptions: [] }),
  );
  const answer = (verdict: ScopeVerdict, nextAction: string): ScopeResult => ({
    schemaVersion: 1,
    verdict,
    ...target,
    baseSha: changes.base,
    headSha: changes.head,
    revision: current?.policy.revision ?? null,
    policySha256: current?.digest ?? null,
    approvalCommentId: current?.commentId ?? null,
    complete: changes.incomplete === null,
    paths,
    notes: approvals.ignored.map(
      (entry) => `Ignored an approval that does not count: ${entry} is not an approver`,
    ),
    nextAction,
  });
  if (approvals.conflict !== null)
    return answer("UNKNOWN", `The approvals cannot be trusted: ${approvals.conflict}.`);
  if (changes.incomplete !== null)
    return answer("UNKNOWN", `Not every changed file is known: ${changes.incomplete}.`);
  if (proposedDigest !== null && proposedDigest !== current?.digest)
    return answer("PENDING_APPROVAL", "An approver has not posted this proposal yet.");
  if (current === null)
    return answer(
      "UNDECLARED",
      "No file scope is approved: `cw scope plan`, then ask an approver to post it.",
    );
  if (paths.some((path) => !path.allowed))
    return answer(
      "BLOCKED",
      "Take the blocked changes out, propose a wider scope with `cw scope plan`, or move them to a new issue. Nothing was changed.",
    );
  return answer(
    "PASS",
    "Every changed file is in the approved scope. This says nothing about what changed inside them.",
  );
}

const unanswered = (
  target: Pick<ScopeResult, "repo" | "issue" | "pr" | "enforcement">,
  verdict: ScopeVerdict,
  nextAction: string,
): ScopeResult => ({
  ...judgeScope(
    target,
    { changed: [], base: null, head: null, incomplete: null },
    { chain: [], conflict: null, ignored: [] },
  ),
  ...{ verdict, nextAction, complete: false },
});

async function approversOrExplain(ctx: ExecContext, repo: string): Promise<Approver[] | string> {
  const approvers = await trustedApprovers(ctx, repo);
  return approvers === null || approvers.length === 0
    ? "The default branch names no scope approvers: run `cw scope setup --approver <login>` and merge that change."
    : approvers;
}

export async function checkLocal(
  ctx: ExecContext,
  repo: string,
  issue: number,
  defaultBranch: string,
  proposedDigest: string | null,
): Promise<ScopeResult> {
  const target = { repo, issue, pr: null, enforcement: "local" as const };
  const approvers = await approversOrExplain(ctx, repo);
  if (typeof approvers === "string") return unanswered(target, "UNSUPPORTED", approvers);
  const approvals = await loadApprovals(ctx, repo, issue, approvers);
  return judgeScope(target, await localChanges(ctx, defaultBranch), approvals, proposedDigest);
}

interface Pull {
  state: string;
  changed_files: number;
  head: { sha: string; ref: string };
  base: { sha: string; ref: string };
}

interface PullFile {
  filename: string;
  previous_filename?: string;
  status: string;
}

const PULL_OPERATIONS: Record<string, ChangedPath["operation"]> = {
  added: "add",
  modified: "modify",
  changed: "modify",
  removed: "delete",
  renamed: "rename",
  copied: "copy",
};
/** GitHub lists at most this many files of a pull request. */
export const MAX_PULL_FILES = 3000;

async function pullChanges(
  ctx: ExecContext,
  repo: string,
  pr: number,
  pull: Pull,
): Promise<ChangeSet> {
  const refs = { base: pull.base.sha, head: pull.head.sha };
  const incomplete = (why: string): ChangeSet => ({ changed: [], ...refs, incomplete: why });
  if (pull.changed_files >= MAX_PULL_FILES)
    return incomplete(`GitHub lists only the first ${MAX_PULL_FILES} files`);
  const files: PullFile[] = [];
  for (let page = 1; files.length < pull.changed_files; page++) {
    const batch = await ghJson<PullFile[]>(ctx, [
      ...["api", `repos/${repo}/pulls/${pr}/files?per_page=100&page=${page}`],
    ]);
    if (batch.length === 0) break;
    files.push(...batch);
  }
  if (files.length !== pull.changed_files)
    return incomplete(`GitHub listed ${files.length} of ${pull.changed_files} files`);
  // The file list does not say what is a symlink or a submodule; the tree does.
  const modes = new Map<string, string[]>();
  for (const sha of [refs.base, refs.head]) {
    const tree = await ghJson<{ truncated: boolean; tree: { path: string; mode: string }[] }>(ctx, [
      ...["api", `repos/${repo}/git/trees/${sha}?recursive=1`],
    ]);
    if (tree.truncated) return incomplete("the repository is too large to read its file modes");
    for (const entry of tree.tree)
      modes.set(entry.path, [...(modes.get(entry.path) ?? []), entry.mode]);
  }
  const changed = files.map((file): ChangedPath => {
    const both = [file.filename, file.previous_filename ?? file.filename];
    return {
      path: file.filename,
      operation: PULL_OPERATIONS[file.status] ?? "unknown",
      kind: kindOf(...both.flatMap((path) => modes.get(path) ?? [])),
      ...(file.previous_filename === undefined ? {} : { previousPath: file.previous_filename }),
    };
  });
  return { changed, ...refs, incomplete: null };
}

/** `<login>/<type>/<issue>-<slug>`; the PR body is not asked, because its author can edit it. */
export function issueOfBranch(ref: string): number | null {
  const match = /^[^/]+\/[a-z]+\/([1-9]\d*)-/.exec(ref);
  return match ? Number(match[1]) : null;
}

/** Judge a pull request as GitHub has it, and again if it moved meanwhile. */
export async function checkPull(
  ctx: ExecContext,
  repo: string,
  pr: number,
  givenIssue: number | null,
): Promise<ScopeResult> {
  const read = () => ghJson<Pull>(ctx, ["api", `repos/${repo}/pulls/${pr}`]);
  const pull = await read();
  const issue = givenIssue ?? issueOfBranch(pull.head.ref);
  const target = { repo, issue, pr, enforcement: "advisory" as const };
  if (issue === null)
    return unanswered(target, "UNDECLARED", "The branch names no issue; pass --issue N.");
  const approvers = await approversOrExplain(ctx, repo);
  if (typeof approvers === "string") return unanswered(target, "UNSUPPORTED", approvers);
  const approvals = await loadApprovals(ctx, repo, issue, approvers);
  const result = judgeScope(target, await pullChanges(ctx, repo, pr, pull), approvals);
  const [after, again] = [await read(), await loadApprovals(ctx, repo, issue, approvers)];
  const moved =
    after.head.sha !== pull.head.sha ||
    after.base.sha !== pull.base.sha ||
    again.conflict !== approvals.conflict ||
    again.chain.at(-1)?.digest !== approvals.chain.at(-1)?.digest;
  return moved
    ? {
        ...result,
        verdict: "STALE",
        nextAction: "The PR or its approval changed during the check; run it again.",
      }
    : result;
}

/** Remote trouble is a verdict of its own, so that no caller can mistake it for success. */
export async function orUnknown(
  target: Pick<ScopeResult, "repo" | "issue" | "pr" | "enforcement">,
  check: () => Promise<ScopeResult>,
): Promise<ScopeResult> {
  try {
    return await check();
  } catch (error) {
    if (!(error instanceof CutwaterError) || error.code === "USAGE" || error.code === "AUTH")
      throw error;
    return unanswered(target, "UNKNOWN", `${error.message}. ${error.remediation}`);
  }
}
