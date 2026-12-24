// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { localChanges, parseRaw, type ChangedPath } from "../src/lib/changedpaths.ts";
import { assertAllowed } from "../src/lib/exec.ts";
import type { Manifest } from "../src/lib/manifest.ts";
import { matches, pathProblem, patternProblem, sensitiveReason } from "../src/lib/pathrules.ts";
import { checkPull, issueOfBranch, judgePath, orUnknown } from "../src/lib/scopecheck.ts";
import {
  approvalComment,
  canonicalPolicy,
  parseApproval,
  policyDigest,
  proposePolicy,
  resolveApprovals,
  trustedApprovers,
  type IssueComment,
  type ScopePolicy,
} from "../src/lib/scopepolicy.ts";
import { sandbox, writeFiles } from "./helpers.ts";
import { MUTATING } from "./integration/harness.ts";

const REPO = "octocat/demo";
const HUMAN = { login: "octocat", id: 1 };
const FIRST: ScopePolicy = {
  ...{ schemaVersion: 1, repo: REPO, issue: 42, revision: 1 },
  allow: [
    { pattern: "src/auth/session.ts", reason: "refresh state" },
    { pattern: "test/auth/**", reason: "tests" },
  ],
  ...{ sensitiveExceptions: [], parentRevisionDigest: null },
};
const SECOND: ScopePolicy = {
  ...FIRST,
  revision: 2,
  allow: [...FIRST.allow, { pattern: "src/http/client.ts", reason: "shared interceptor" }],
  parentRevisionDigest: policyDigest(FIRST),
};

let nextId = 1;
const comment = (body: string, extra: Partial<IssueComment> = {}): IssueComment => ({
  ...{ id: nextId++, body, created_at: "t", updated_at: "t" },
  user: { ...HUMAN, type: "User" },
  performed_via_github_app: null,
  ...extra,
});
const resolve = (...comments: IssueComment[]) => resolveApprovals(comments, [HUMAN], REPO, 42);

test("patterns match by segment, with case, and never a parent", () => {
  const cases: [string, string, boolean][] = [
    ["src/auth/**", "src/auth/token.ts", true],
    ["src/auth/**", "src/auth/a/b/token.ts", true],
    ["src/auth/**", "src/auth", false],
    ["src/auth/**", "src/authority/x.ts", false],
    ["src/auth/**", "src/billing/token.ts", false],
    ["src/auth/*.ts", "src/auth/token.ts", true],
    ["src/auth/*.ts", "src/auth/nested/token.ts", false],
    ["src/*/x*y.ts", "src/a/xy.ts", true],
    ["src/ab*ba.ts", "src/aba.ts", false],
    ["src/**/index.ts", "src/a/b/index.ts", true],
    ["src/auth/token.ts", "src/auth/Token.ts", false],
  ];
  for (const [pattern, path, expected] of cases)
    assert.equal(matches(pattern, path), expected, `${pattern} ~ ${path}`);
  // Many wildcards stay fast.
  const nasty = `a/${"**/".repeat(40)}z`;
  assert.equal(matches(nasty, `a/${"b/".repeat(200)}y`), false);
});

test("ambiguous paths and broad patterns are refused (security)", () => {
  for (const path of ["", "/etc/x", "a//b", "a/../b", "./a", "a\\b", "a\nb", "a\u202Eb", "a\uFFFD"])
    assert.notEqual(pathProblem(path), null, JSON.stringify(path));
  assert.equal(pathProblem("src/café/日本.ts"), null);
  for (const pattern of ["**", "**/*", "*", "*/x", "src/a**", "src/[ab].ts", "src/{a,b}", "src/?"])
    assert.notEqual(patternProblem(pattern), null, pattern);
  for (const path of [
    ".github/workflows/ci.yml",
    ".GitHub/x",
    "CODEOWNERS",
    "a/.npmrc",
    "AGENTS.md",
  ])
    assert.notEqual(sensitiveReason(path), null, path);
  assert.equal(sensitiveReason("src/agents.ts"), null);
});

test("each kind of change is judged by every path it touches", () => {
  const policy = {
    allow: [{ pattern: "src/**" }, { pattern: ".github/**" }],
    sensitiveExceptions: [{ path: ".github/workflows/ci.yml" }],
  };
  const judge = (change: Partial<ChangedPath>) =>
    judgePath({ path: "src/a.ts", operation: "modify", kind: "regular", ...change }, policy);
  assert.equal(judge({}).allowed, true);
  assert.equal(judge({ operation: "delete" }).allowed, true);
  assert.equal(judge({ path: "docs/a.md", operation: "delete" }).allowed, false);
  assert.equal(judge({ operation: "rename", previousPath: "docs/a.ts" }).allowed, false);
  assert.equal(
    judge({ path: "lib/a.ts", operation: "rename", previousPath: "src/a.ts" }).allowed,
    false,
  );
  assert.equal(judge({ operation: "rename", previousPath: "src/b.ts" }).allowed, true);
  assert.match(judge({ path: ".github/workflows/release.yml" }).reason, /its own approval/);
  assert.equal(judge({ path: ".github/workflows/ci.yml" }).allowed, true);
  assert.match(judge({ kind: "symlink" }).reason, /symlink/);
  assert.match(judge({ kind: "submodule" }).reason, /submodule/);
  assert.equal(judge({ operation: "unknown" }).allowed, false);
});

test("a policy has one encoding, and its comment survives a round trip", () => {
  const shuffled = { ...FIRST, repo: "Octocat/Demo", allow: [...FIRST.allow].reverse() };
  assert.equal(canonicalPolicy(shuffled), canonicalPolicy(FIRST));
  const parsed = parseApproval(approvalComment(FIRST).replace(/\n/g, "\r\n"));
  assert.equal(typeof parsed === "string" ? parsed : policyDigest(parsed), policyDigest(FIRST));
});

test("only the exact, unedited comment of an approver counts (security)", () => {
  const good = approvalComment(FIRST);
  assert.equal(resolve(comment(good)).chain.length, 1);
  const ignored = [
    comment(good, { user: { login: "mallory", id: 9, type: "User" } }),
    comment(good, { user: { login: "octocat", id: 9, type: "User" } }),
    comment(good, { user: { login: "octo-bot[bot]", id: 1, type: "Bot" } }),
    comment(good, { performed_via_github_app: { slug: "octo-bot" } }),
  ];
  const state = resolve(...ignored);
  assert.deepEqual([state.chain.length, state.conflict, state.ignored.length], [0, null, 4]);
  // Quoting an approval is not approving.
  assert.equal(resolve(comment(`No, not this:\n\n${good}`)).chain.length, 0);

  const conflict = (...comments: IssueComment[]) => resolve(...comments).conflict ?? "";
  assert.match(conflict(comment(good, { updated_at: "later" })), /edited/);
  assert.match(conflict(comment(good.replace("refresh state", "anything"))), /differ|digest/);
  assert.match(conflict(comment(good.replace("src/auth/session.ts`", "src/**`"))), /differ/);
  assert.match(conflict(comment(approvalComment({ ...FIRST, issue: 43 }))), /#43/);
  assert.match(conflict(comment(approvalComment({ ...FIRST, repo: "octocat/other" }))), /other/);
});

test("revisions form one chain; gaps and forks stop everything", () => {
  const [one, two] = [comment(approvalComment(FIRST)), comment(approvalComment(SECOND))];
  assert.equal(resolve(two, one).chain.at(-1)?.policy.revision, 2);
  assert.match(resolve(two).conflict ?? "", /revision 1 is missing/);
  const fork = { ...FIRST, allow: [{ pattern: "src/other.ts", reason: "x" }] };
  assert.match(resolve(one, comment(approvalComment(fork))).conflict ?? "", /approved twice/);
  const orphan = { ...SECOND, parentRevisionDigest: "0".repeat(64) };
  assert.match(resolve(one, comment(approvalComment(orphan))).conflict ?? "", /does not follow/);
});

test("a proposal must list sensitive files one by one", () => {
  const propose = (input: object) => proposePolicy(input, REPO, 42, null);
  const rule = (pattern: string) => ({ allow: [{ pattern, reason: "r" }] });
  assert.equal(propose(rule("src/a.ts")).revision, 1);
  assert.throws(() => propose(rule(".github/workflows/ci.yml")), /list it in sensitiveExceptions/);
  assert.throws(() => propose({}), /allows nothing/);
  assert.throws(() => propose({ ...rule("src/a.ts"), approved: true }), /unknown property/);
  assert.throws(
    () => propose({ sensitiveExceptions: [{ path: ".github/**", reason: "r" }] }),
    /exact path/,
  );
});

test("local changes include committed, staged, unstaged and untracked files", async () => {
  const { root, ctx } = sandbox({
    files: {
      "keep.ts": "1",
      "edit.ts": "1",
      "gone.ts": "1",
      "old.ts": "a\nb\nc\n",
      "stage.ts": "1",
    },
  });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: root,
      encoding: "utf8",
    });
  git("add", ".");
  git("commit", "-qm", "base");
  assert.match((await localChanges(ctx, "main")).incomplete ?? "", /origin\/main/);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFiles(root, { "new file.ts": "x", ".gitignore": "ignored.ts\n", "ignored.ts": "x" });
  rmSync(join(root, "gone.ts"));
  renameSync(join(root, "old.ts"), join(root, "renamed.ts"));
  git("add", "-A");
  git("commit", "-qm", "work");
  writeFileSync(join(root, "edit.ts"), "2");
  // Staged and then undone in the working tree: it would still be committed.
  writeFileSync(join(root, "stage.ts"), "2");
  git("add", "stage.ts");
  writeFileSync(join(root, "stage.ts"), "1");
  writeFiles(root, { "untracked\n.ts": "x" });
  symlinkSync("/etc", join(root, "link"));
  git("add", "link");
  const before = git("status", "--porcelain");
  const { changed, incomplete } = await localChanges(ctx, "main");
  assert.equal(incomplete, null);
  assert.deepEqual(
    changed.map((c) => [c.operation, c.previousPath ?? null, c.path, c.kind]),
    [
      ["add", null, ".gitignore", "regular"],
      ["modify", null, "edit.ts", "regular"],
      ["delete", null, "gone.ts", "regular"],
      ["add", null, "link", "symlink"],
      ["add", null, "new file.ts", "regular"],
      ["rename", "old.ts", "renamed.ts", "regular"],
      ["modify", null, "stage.ts", "regular"],
      ["add", null, "untracked\n.ts", "regular"],
    ],
  );
  assert.equal(git("status", "--porcelain"), before);
});

test("a diff that cannot be parsed is never an empty one", () => {
  assert.deepEqual(parseRaw(""), []);
  assert.throws(() => parseRaw("garbage\0"));
  assert.throws(() => parseRaw(`:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0`));
  assert.throws(() => assertAllowed("git", ["diff", "--raw"], REPO), /external diff/);
});

const V2 = JSON.parse(
  readFileSync(new URL("./fixtures/manifest/v2.json", import.meta.url), "utf8"),
) as Manifest;
const TRUSTED = JSON.stringify({ ...V2, scopeGuard: { approvers: [HUMAN] } });

function pullWorld(files: Record<string, unknown>[], count?: number) {
  const box = sandbox();
  box.ctx.repo = REPO;
  const repo = box.state.repos[REPO];
  assert.ok(repo);
  repo.contents = { ".github/cutwater.json": TRUSTED };
  repo.issueComments = { 42: [comment(approvalComment(FIRST))] };
  const pull = { ref: "octocat/fix/42-refresh", heads: ["h1"], files, ...(count ? { count } : {}) };
  repo.pullData = { 57: pull };
  const check = () =>
    orUnknown({ repo: REPO, issue: null, pr: 57, enforcement: "advisory" }, () =>
      checkPull(box.ctx, REPO, 57, null),
    );
  return { ...box, repo, pull, check };
}
const file = (filename: string, status = "modified") => ({ filename, status });

test("a PR passes only when every file is approved; removing or approving one fixes it", async () => {
  const w = pullWorld([file("src/auth/session.ts"), file("src/http/client.ts")]);
  const blocked = await w.check();
  assert.equal(blocked.verdict, "BLOCKED");
  assert.equal(blocked.enforcement, "advisory");
  assert.match(blocked.paths[1]?.reason ?? "", /src\/http\/client\.ts is outside/);
  // An agent cannot help itself with a comment of its own.
  const forged = comment(approvalComment(SECOND), { user: { login: "bot", id: 7, type: "Bot" } });
  w.repo.issueComments?.[42]?.push(forged);
  assert.equal((await w.check()).verdict, "BLOCKED");
  w.repo.issueComments?.[42]?.push(comment(approvalComment(SECOND)));
  assert.equal((await w.check()).verdict, "PASS");
  const removed = pullWorld([file("src/auth/session.ts")]);
  assert.equal((await removed.check()).verdict, "PASS");
  assert.equal(w.state.calls.filter((args) => MUTATING(args)).length, 0);
});

test("a PR check needs the whole file list, at every size", async () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => file(`test/auth/${i}.ts`));
  for (const n of [1, 100, 101, 250])
    assert.equal((await pullWorld(many(n)).check()).verdict, "PASS");
  assert.equal((await pullWorld(many(100), 101).check()).verdict, "UNKNOWN");
  assert.equal((await pullWorld(many(1), 3000).check()).verdict, "UNKNOWN");
  const truncated = pullWorld(many(1));
  truncated.repo.truncated = true;
  assert.equal((await truncated.check()).verdict, "UNKNOWN");
  const linked = pullWorld(many(1));
  linked.repo.tree = [{ path: "test/auth/0.ts", mode: "120000" }];
  assert.equal((await linked.check()).verdict, "BLOCKED");
});

test("a PR that moves during the check is stale; an unreadable one is unknown", async () => {
  const moving = pullWorld([file("src/auth/session.ts")]);
  moving.pull.heads = ["h1", "h2"];
  assert.equal((await moving.check()).verdict, "STALE");
  const down = pullWorld([file("src/auth/session.ts")]);
  down.state.failures.push({
    match: `api repos/${REPO}/pulls/57/files`,
    times: 9,
    stderr: "HTTP 502",
  });
  assert.equal((await down.check()).verdict, "UNKNOWN");
  assert.equal(issueOfBranch("octocat/fix/42-refresh"), 42);
  assert.equal(issueOfBranch("patch-1"), null);
});

test("approvers come from the default branch only", async () => {
  const w = pullWorld([]);
  assert.deepEqual(await trustedApprovers(w.ctx, REPO), [HUMAN]);
  // The working tree of the PR may claim anything.
  writeFiles(w.root, { ".github/cutwater.json": TRUSTED.replace('"id":1', '"id":666') });
  assert.deepEqual(await trustedApprovers(w.ctx, REPO), [HUMAN]);
  w.repo.contents = {};
  assert.equal((await w.check()).verdict, "UNSUPPORTED");
  w.repo.contents = { ".github/cutwater.json": "{}" };
  assert.equal((await w.check()).verdict, "UNKNOWN");
});
