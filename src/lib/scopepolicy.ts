// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * The approved file scope of one issue, and the comment that approves it.
 * An agent may write a policy; only a comment by a listed approver makes it
 * count. Comments are parsed as data in one exact format.
 */
import { createHash } from "node:crypto";
import { CutwaterError } from "./errors.ts";
import { ghJson, type ExecContext } from "./exec.ts";
import { validateManifest, type Manifest } from "./manifest.ts";
import { pathProblem, patternProblem, sensitiveReason } from "./pathrules.ts";
import { MANIFEST_PATH } from "../version.ts";

export interface ScopePolicy {
  schemaVersion: 1;
  repo: string;
  issue: number;
  revision: number;
  allow: { pattern: string; reason: string }[];
  sensitiveExceptions: { path: string; reason: string }[];
  parentRevisionDigest: string | null;
}

export interface Approver {
  login: string;
  id: number;
}

const MAX_RULES = 100;
const MAX_REASON = 200;
const MAX_COMMENT_PAGES = 10;
const MARKER = "<!-- cutwater:scope-approval:v1 -->";
const DIGEST = /^[0-9a-f]{64}$/;
const FENCE = "```";

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function ruleProblems(value: unknown, name: string, key: "pattern" | "path"): string[] {
  if (!Array.isArray(value) || value.length > MAX_RULES)
    return [`${name} must be a list of at most ${MAX_RULES} rules`];
  return value.flatMap((rule: unknown, index) => {
    const at = `${name}[${index}]`;
    if (!isObject(rule) || Object.keys(rule).some((k) => k !== key && k !== "reason"))
      return [`${at} must hold only ${key} and reason`];
    const problems: string[] = [];
    const text = rule[key];
    const problem =
      typeof text !== "string"
        ? "must be text"
        : key === "path" && text.includes("*")
          ? "must be an exact path"
          : key === "path"
            ? pathProblem(text)
            : patternProblem(text);
    if (problem !== null) problems.push(`${at}.${key} ${problem}`);
    if (
      typeof rule.reason !== "string" ||
      rule.reason.trim() === "" ||
      rule.reason.length > MAX_REASON ||
      /[\p{Cc}\p{Cf}`]/u.test(rule.reason)
    )
      problems.push(`${at}.reason must be one plain line of at most ${MAX_REASON} characters`);
    return problems;
  });
}

export function policyProblems(value: unknown): string[] {
  if (!isObject(value)) return ["the policy must be an object"];
  const known = ["schemaVersion", "repo", "issue", "revision", "allow"];
  known.push("sensitiveExceptions", "parentRevisionDigest");
  const problems = Object.keys(value)
    .filter((key) => !known.includes(key))
    .map((key) => `unknown property "${key}"`);
  if (value.schemaVersion !== 1) problems.push("schemaVersion must be 1");
  if (typeof value.repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(value.repo))
    problems.push("repo must be owner/name");
  for (const key of ["issue", "revision"])
    if (!Number.isSafeInteger(value[key]) || (value[key] as number) < 1)
      problems.push(`${key} must be a positive integer`);
  problems.push(...ruleProblems(value.allow, "allow", "pattern"));
  problems.push(...ruleProblems(value.sensitiveExceptions, "sensitiveExceptions", "path"));
  if (
    Array.isArray(value.allow) &&
    Array.isArray(value.sensitiveExceptions) &&
    value.allow.length + value.sensitiveExceptions.length === 0
  )
    problems.push("the policy allows nothing");
  const parent = value.parentRevisionDigest;
  if (value.revision === 1 ? parent !== null : typeof parent !== "string" || !DIGEST.test(parent))
    problems.push("parentRevisionDigest must be null for revision 1 and a digest after that");
  return problems;
}

/** One byte sequence per policy: fixed key order, rules sorted and without duplicates. */
export function canonicalPolicy(policy: ScopePolicy): string {
  const sorted = <T extends object>(rules: T[], key: (rule: T) => string) =>
    [...new Map(rules.map((rule) => [key(rule), rule])).entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, rule]) => rule);
  return JSON.stringify({
    schemaVersion: 1,
    repo: policy.repo.toLowerCase(),
    issue: policy.issue,
    revision: policy.revision,
    allow: sorted(policy.allow, (rule) => rule.pattern).map(({ pattern, reason }) => ({
      pattern,
      reason,
    })),
    sensitiveExceptions: sorted(policy.sensitiveExceptions, (rule) => rule.path).map(
      ({ path, reason }) => ({ path, reason }),
    ),
    parentRevisionDigest: policy.parentRevisionDigest,
  });
}

export const policyDigest = (policy: ScopePolicy): string =>
  createHash("sha256").update(canonicalPolicy(policy), "utf8").digest("hex");

/** The exact comment an approver posts. The JSON is canonical, so its digest can be recomputed. */
export function approvalComment(given: ScopePolicy): string {
  // Listed in the canonical order, so the readable part has one form too.
  const policy = JSON.parse(canonicalPolicy(given)) as ScopePolicy;
  const digest = policyDigest(policy);
  const line = (text: string, reason: string) => `- \`${text}\`: ${reason}`;
  return [
    MARKER,
    `### Approved file scope for #${policy.issue}, revision ${policy.revision}`,
    "",
    ...policy.allow.map((rule) => line(rule.pattern, rule.reason)),
    ...(policy.sensitiveExceptions.length > 0
      ? [
          "",
          "**Sensitive files, approved one by one:**",
          "",
          ...policy.sensitiveExceptions.map((rule) => line(rule.path, rule.reason)),
        ]
      : []),
    "",
    `Policy SHA-256: ${digest}`,
    "",
    `${FENCE}json`,
    canonicalPolicy(policy),
    FENCE,
    "",
  ].join("\n");
}

/** The policy in an approval comment, or why it does not count. */
export function parseApproval(body: string): ScopePolicy | string {
  const text = body.replace(/\r\n/g, "\n");
  if (text.length > 100_000) return "the comment is too long";
  const digests = [...text.matchAll(/^Policy SHA-256: (\S+)$/gm)];
  const blocks = [...text.matchAll(/^```json\n([^\n]*)\n```$/gm)];
  if (digests.length !== 1 || blocks.length !== 1) return "it does not have the exact format";
  let value: unknown;
  try {
    value = JSON.parse(blocks[0]?.[1] ?? "");
  } catch {
    return "its policy is not valid JSON";
  }
  const problems = policyProblems(value);
  if (problems.length > 0) return problems.join("; ");
  const policy = value as ScopePolicy;
  if (policyDigest(policy) !== digests[0]?.[1]) return "its digest does not match its policy";
  // The readable part must say what the JSON says, or a person approved something else.
  if (approvalComment(policy).trim() !== text.trim()) return "its text and its policy differ";
  return policy;
}

export interface IssueComment {
  id: number;
  body: string | null;
  created_at: string;
  updated_at: string;
  user: { login: string; id: number; type: string } | null;
  performed_via_github_app?: object | null;
}

export interface Approval {
  policy: ScopePolicy;
  digest: string;
  commentId: number;
  approver: Approver;
}

export interface ApprovalState {
  /** The approved revisions, oldest first; the last one is in force. */
  chain: Approval[];
  /** Set when the approvals cannot be trusted as a whole; nothing passes then. */
  conflict: string | null;
  /** Approval-shaped comments by accounts that may not approve. */
  ignored: string[];
}

/** Pure: which approvals count. Any doubt about an approver's comment is a conflict. */
export function resolveApprovals(
  comments: IssueComment[],
  approvers: Approver[],
  repo: string,
  issue: number,
): ApprovalState {
  const state: ApprovalState = { chain: [], conflict: null, ignored: [] };
  const conflict = (why: string): ApprovalState => ({ ...state, chain: [], conflict: why });
  const found = new Map<number, Approval>();
  for (const comment of comments) {
    if (!(comment.body ?? "").includes("cutwater:scope-approval")) continue;
    const approver = approvers.find((entry) => entry.id === comment.user?.id);
    if (
      approver === undefined ||
      comment.user?.type !== "User" ||
      comment.performed_via_github_app
    ) {
      state.ignored.push(`comment ${comment.id} by @${comment.user?.login ?? "ghost"}`);
      continue;
    }
    // Quoting an approval in a sentence is not an approval.
    if (!(comment.body ?? "").trimStart().startsWith(MARKER)) continue;
    // Anyone who may write to issues, a bot included, can edit another person's comment.
    if (comment.updated_at !== comment.created_at)
      return conflict(`comment ${comment.id} was edited after it was posted; post a new one`);
    const policy = parseApproval(comment.body ?? "");
    if (typeof policy === "string") return conflict(`comment ${comment.id}: ${policy}`);
    if (policy.repo !== repo.toLowerCase() || policy.issue !== issue)
      return conflict(`comment ${comment.id} is for ${policy.repo}#${policy.issue}`);
    const digest = policyDigest(policy);
    const other = found.get(policy.revision);
    if (other !== undefined && other.digest !== digest)
      return conflict(`revision ${policy.revision} was approved twice with different content`);
    if (other === undefined)
      found.set(policy.revision, { policy, digest, commentId: comment.id, approver });
  }
  const chain = [...found.values()].sort((a, b) => a.policy.revision - b.policy.revision);
  for (const [index, approval] of chain.entries()) {
    if (approval.policy.revision !== index + 1)
      return conflict(`the approval of revision ${index + 1} is missing`);
    if (approval.policy.parentRevisionDigest !== (chain[index - 1]?.digest ?? null))
      return conflict(`revision ${index + 1} does not follow the approved revision before it`);
  }
  return { ...state, chain };
}

/** Who may approve: read from the default branch on GitHub, never from the working tree. */
export async function trustedApprovers(ctx: ExecContext, repo: string): Promise<Approver[] | null> {
  let file: { content: string; encoding: string };
  try {
    file = await ghJson(ctx, ["api", `repos/${repo}/contents/${MANIFEST_PATH}`]);
  } catch (error) {
    if (error instanceof CutwaterError && error.code === "NOT_FOUND") return null;
    throw error;
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
  } catch {
    throw new CutwaterError(
      "VALIDATION",
      `${MANIFEST_PATH} on the default branch is not valid JSON`,
    );
  }
  if (validateManifest(manifest).length > 0)
    throw new CutwaterError("VALIDATION", `${MANIFEST_PATH} on the default branch is not valid`);
  return (manifest as Manifest).scopeGuard?.approvers ?? null;
}

export async function loadApprovals(
  ctx: ExecContext,
  repo: string,
  issue: number,
  approvers: Approver[],
): Promise<ApprovalState> {
  const comments: IssueComment[] = [];
  for (let page = 1; ; page++) {
    const batch = await ghJson<IssueComment[]>(ctx, [
      ...["api", `repos/${repo}/issues/${issue}/comments?per_page=100&page=${page}`],
    ]);
    comments.push(...batch);
    if (batch.length < 100) break;
    if (page === MAX_COMMENT_PAGES)
      throw new CutwaterError("REMOTE", `#${issue} has too many comments to read all approvals`);
  }
  return resolveApprovals(comments, approvers, repo, issue);
}

/** The next revision for the paths an agent proposes. Sensitive paths must be listed as such. */
export function proposePolicy(
  input: unknown,
  repo: string,
  issue: number,
  current: Approval | null,
): ScopePolicy {
  const given = isObject(input) ? input : {};
  const policy = {
    schemaVersion: 1,
    repo: repo.toLowerCase(),
    issue,
    revision: (current?.policy.revision ?? 0) + 1,
    allow: given.allow ?? [],
    sensitiveExceptions: given.sensitiveExceptions ?? [],
    parentRevisionDigest: current?.digest ?? null,
  };
  const problems = policyProblems(policy);
  for (const key of Object.keys(given))
    if (key !== "allow" && key !== "sensitiveExceptions")
      problems.push(`unknown property "${key}"`);
  if (problems.length === 0)
    for (const { pattern } of (policy as ScopePolicy).allow) {
      const why = pattern.includes("*") ? null : sensitiveReason(pattern);
      if (why !== null)
        problems.push(`${pattern} is sensitive (${why}): list it in sensitiveExceptions`);
    }
  if (problems.length > 0)
    throw new CutwaterError("VALIDATION", `The proposed scope is invalid: ${problems.join("; ")}`);
  return JSON.parse(canonicalPolicy(policy as ScopePolicy)) as ScopePolicy;
}
