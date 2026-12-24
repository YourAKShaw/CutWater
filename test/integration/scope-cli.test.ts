// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { writeFiles } from "../helpers.ts";
import { MUTATING, prepare, world } from "./harness.ts";

const REPO = "octocat/demo";
const allow = [
  { pattern: "src/auth/session.ts", reason: "refresh state" },
  { pattern: "test/auth/**", reason: "tests" },
];

test("cw scope: setup, plan, approval, check, and strict is refused", () => {
  const w = world();
  w.setState((state) => void (state.users = { octocat: { id: 1, type: "User" } }));
  const files = prepare(w);
  assert.equal(w.cli(["apply", "--plan", files.plan, "--yes", "none"]).code, 0);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: w.root,
    });
  const writes = () => w.ghCalls().filter(MUTATING).length;
  const before = writes();
  assert.equal(w.cli(["scope", "setup", "--approver", "octocat"]).code, 0);
  git("add", "-A");
  git("commit", "-qm", "setup");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const check = (...extra: string[]) => w.cli(["scope", "check", "--issue", "42", ...extra]);
  assert.equal(check().code, 3, "approvers on the working tree do not count");
  const manifest = readFileSync(join(w.root, ".github/cutwater.json"), "utf8");
  const github = (
    change: (repo: NonNullable<ReturnType<typeof w.state>["repos"][string]>) => void,
  ) =>
    w.setState((state) => {
      const repo = state.repos[REPO];
      assert.ok(repo);
      change(repo);
    });
  github((repo) => void (repo.contents = { ".github/cutwater.json": manifest }));
  assert.equal(check().code, 2);
  const at = (name: string) => join(w.statePath, "..", name);
  writeFileSync(at("in.json"), JSON.stringify({ allow }));
  const approval = () => ({
    ...{ id: 1, body: readFileSync(at("a.md"), "utf8"), created_at: "t", updated_at: "t" },
    user: { login: "octocat", id: 1, type: "User" },
  });
  const plan = ["scope", "plan", "--issue", "42", "--data", at("in.json"), "--out", at("p.json")];
  assert.match(w.cli(plan).stdout, /\+ test\/auth\/\*\*/);
  assert.match(check("--plan", at("p.json")).stdout, /PENDING_APPROVAL/);
  const message = ["scope", "approval-message", "--plan", at("p.json"), "--out", at("a.md")];
  assert.equal(w.cli(message).code, 0);
  github((repo) => void (repo.issueComments = { 42: [approval()] }));
  writeFiles(w.root, { "src/auth/session.ts": "x" });
  assert.equal(check("--plan", at("p.json")).code, 0);
  writeFiles(w.root, { "src/billing.ts": "x" });
  const blocked = check();
  assert.equal(blocked.code, 4);
  assert.match(blocked.stdout, /✗ "src\/billing\.ts" \(add\)/);
  assert.equal(check("--strict").code, 3);
  assert.match(w.cli(["scope", "status", "--issue", "42"]).stdout, /revision 1/);
  assert.equal(writes(), before);
});

test("cw scope drift reports signals, exits 0 and writes nothing", () => {
  const w = world({ files: { "a.txt": "a" } });
  const body = "## Goal\n\nUsers see lists.\n\n## Acceptance criteria\n\n- [ ] Shows lists\n";
  w.setState((state) => {
    const repo = state.repos["octocat/demo"];
    assert.ok(repo);
    const author = { user: { login: "octocat" }, author_association: "OWNER" };
    const issue = { number: 1, title: "Lists", state: "open", html_url: "", labels: [], body };
    repo.threads = { 1: { issue: { ...issue, ...author }, comments: [] } };
  });
  const before = w.state().calls.filter((args) => MUTATING(args)).length;
  const data = join(w.root, "..", `drift-${process.pid}.json`);
  writeFileSync(data, JSON.stringify({ text: "Add a dark mode toggle", files: [] }));
  const result = w.cli(["scope", "drift", "--issue", "1", "--data", data, "--json"]);
  rmSync(data);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout) as { result: string; advisory: boolean };
  assert.deepEqual([report.result, report.advisory], ["possible_scope_drift", true]);
  assert.equal(w.state().calls.filter((args) => MUTATING(args)).length, before);
});
