// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * The repository policy (ADR 0016): one file on the default branch that both
 * the agent and the pull request check read, named by commit and digest. A
 * copy in a branch or a pull request never counts.
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { CutwaterError } from "./errors.ts";
import { ghJson, type ExecContext } from "./exec.ts";

export const POLICY_PATH = ".github/cutwater-policy.json";
const MAX_BYTES = 64 * 1024;
const MAX_RULES = 50;

export interface DependencyRule {
  id: string;
  kind: "npm-direct-dependency-names";
  mode: "deny-additions";
  includeDevDependencies: boolean;
  includeOptionalDependencies: boolean;
  includePeerDependencies: boolean;
}

export interface Policy {
  schemaVersion: 1;
  revision: number;
  repository: string;
  rules: DependencyRule[];
}

export interface PolicySnapshot {
  repository: string;
  defaultBranch: string;
  policyPath: string;
  /** The default-branch commit the file was read at. */
  policyCommitSha: string;
  /** SHA-256 of the exact file bytes. */
  policySha256: string;
  policy: Policy;
}

/** The first object key that appears twice; JSON.parse would silently keep the last one. */
export function duplicateKey(json: string): string | null {
  // The text is valid JSON here, so tokens alone show the structure.
  const stack: (Set<string> | null)[] = [];
  const tokens = json.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]/g);
  let previous = "";
  let pending: string | null = null;
  for (const [token] of tokens) {
    if (token === "{") stack.push(new Set());
    else if (token === "[") stack.push(null);
    else if (token === "}" || token === "]") stack.pop();
    else if (token === ":" && pending !== null) {
      const keys = stack.at(-1);
      if (keys) {
        if (keys.has(pending)) return pending;
        keys.add(pending);
      }
    }
    pending =
      token.startsWith('"') && (previous === "{" || previous === ",")
        ? (JSON.parse(token) as string)
        : null;
    previous = token;
  }
  return null;
}

/** Parse JSON strictly: UTF-8 without a BOM, bounded, no duplicate keys. */
export function strictJson(bytes: Buffer, name: string, maxBytes: number): unknown {
  const bad = (why: string) => new CutwaterError("VALIDATION", `${name} ${why}`);
  if (bytes.length > maxBytes) throw bad(`is larger than ${maxBytes} bytes`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw bad("is not valid UTF-8");
  }
  if (text.startsWith("\uFEFF")) throw bad("starts with a byte order mark");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw bad("is not valid JSON");
  }
  const twice = duplicateKey(text);
  if (twice !== null) throw bad(`has the key ${JSON.stringify(twice)} twice`);
  return value;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const INCLUDES = [
  "includeDevDependencies",
  "includeOptionalDependencies",
  "includePeerDependencies",
] as const;

export function parsePolicy(bytes: Buffer, repo: string): Policy {
  const value = strictJson(bytes, POLICY_PATH, MAX_BYTES);
  const problems: string[] = [];
  const only = (object: Record<string, unknown>, keys: readonly string[], at: string) => {
    for (const key of Object.keys(object))
      if (!keys.includes(key)) problems.push(`${at} has the unknown property "${key}"`);
  };
  if (!isObject(value)) throw new CutwaterError("VALIDATION", `${POLICY_PATH} must be an object`);
  only(value, ["$schema", "schemaVersion", "revision", "repository", "rules"], "the policy");
  if (value.schemaVersion !== 1) problems.push("schemaVersion must be 1");
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1)
    problems.push("revision must be a positive integer");
  if (typeof value.repository !== "string" || value.repository.toLowerCase() !== repo.toLowerCase())
    problems.push(`repository must be ${repo}`);
  const rules: unknown[] = Array.isArray(value.rules) ? value.rules : [];
  if (rules.length === 0 || rules.length > MAX_RULES)
    problems.push(`rules must list 1 to ${MAX_RULES} rules`);
  const ids = new Set<unknown>();
  for (const [index, rule] of rules.entries()) {
    const at = `rules[${index}]`;
    if (!isObject(rule)) {
      problems.push(`${at} must be an object`);
      continue;
    }
    only(rule, ["id", "kind", "mode", ...INCLUDES], at);
    if (typeof rule.id !== "string" || !/^[a-z][a-z0-9.-]{0,79}$/.test(rule.id))
      problems.push(`${at}.id must be a lower-case name`);
    if (ids.has(rule.id)) problems.push(`${at}.id is used twice`);
    ids.add(rule.id);
    // An unknown rule is an error: skipping it would report a pass that nobody checked.
    if (rule.kind !== "npm-direct-dependency-names" || rule.mode !== "deny-additions")
      problems.push(`${at} has a kind or mode this version cannot check`);
    for (const key of INCLUDES)
      if (typeof rule[key] !== "boolean") problems.push(`${at}.${key} must be true or false`);
  }
  if (problems.length > 0)
    throw new CutwaterError("VALIDATION", `${POLICY_PATH} is invalid: ${problems.join("; ")}`);
  return value as unknown as Policy;
}

/** The approved policy, read at one exact commit of the default branch; null when there is none. */
export async function resolvePolicy(
  ctx: ExecContext,
  repo: string,
  defaultBranch: string,
): Promise<PolicySnapshot | null> {
  const { sha } = await ghJson<{ sha: string }>(ctx, [
    ...["api", `repos/${repo}/commits/${encodeURIComponent(defaultBranch)}`],
  ]);
  if (!/^[0-9a-f]{40}$/.test(sha))
    throw new CutwaterError("REMOTE", `GitHub named no commit for ${defaultBranch}`);
  let file: { content: string; encoding: string };
  try {
    file = await ghJson(ctx, ["api", `repos/${repo}/contents/${POLICY_PATH}?ref=${sha}`]);
  } catch (error) {
    if (error instanceof CutwaterError && error.code === "NOT_FOUND") return null;
    throw error;
  }
  if (file.encoding !== "base64")
    throw new CutwaterError("VALIDATION", `${POLICY_PATH} is too large to read`);
  const bytes = Buffer.from(file.content, "base64");
  return {
    ...{ repository: repo, defaultBranch, policyPath: POLICY_PATH, policyCommitSha: sha },
    policySha256: createHash("sha256").update(bytes).digest("hex"),
    policy: parsePolicy(bytes, repo),
  };
}

const DESCRIBE: Record<DependencyRule["kind"], (rule: DependencyRule) => string> = {
  "npm-direct-dependency-names": (rule) => {
    const sections = ["dependencies"];
    if (rule.includeDevDependencies) sections.push("devDependencies");
    if (rule.includeOptionalDependencies) sections.push("optionalDependencies");
    if (rule.includePeerDependencies) sections.push("peerDependencies");
    return `Do not add a new package name to ${sections.join(", ")} of any package.json, new workspaces included. Version changes and removals are fine. New transitive packages and aliases of an existing name are not detected.`;
  },
};

/** What the agent is told, made from the parsed snapshot so that it cannot differ from the check. */
export function guidance(snapshot: PolicySnapshot): string[] {
  return [
    `Repository policy revision ${snapshot.policy.revision} (sha256 ${snapshot.policySha256.slice(0, 12)}, commit ${snapshot.policyCommitSha.slice(0, 7)})`,
    ...snapshot.policy.rules.map((rule) => `[${rule.id}] ${DESCRIBE[rule.kind](rule)}`),
  ];
}

export interface PolicyDiff {
  tightened: string[];
  loosened: string[];
}

/** Rule changes by effect. A rule that only moved or was reformatted is in neither list. */
export function diffPolicies(before: Policy, after: Policy): PolicyDiff {
  const diff: PolicyDiff = { tightened: [], loosened: [] };
  const old = new Map(before.rules.map((rule) => [rule.id, rule]));
  for (const rule of after.rules) {
    const was = old.get(rule.id);
    old.delete(rule.id);
    if (was === undefined) diff.tightened.push(`${rule.id}: added`);
    else
      for (const key of INCLUDES)
        if (was[key] !== rule[key])
          (rule[key] ? diff.tightened : diff.loosened).push(
            `${rule.id}: ${key} is now ${rule[key]}`,
          );
  }
  for (const id of old.keys()) diff.loosened.push(`${id}: removed`);
  return diff;
}

/** Why a new snapshot must not replace the pinned one; null when it may. */
export function lineageProblem(pinned: Policy, current: Policy): string | null {
  const { tightened, loosened } = diffPolicies(pinned, current);
  if (current.revision < pinned.revision)
    return `revision went back from ${pinned.revision} to ${current.revision}; an old policy must be restored under a new, higher revision`;
  if (current.revision === pinned.revision && tightened.length + loosened.length > 0)
    return `the rules changed but the revision is still ${current.revision}; raise it`;
  return null;
}
