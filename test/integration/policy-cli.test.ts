// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { world } from "./harness.ts";

const rule = {
  ...{ id: "deps", kind: "npm-direct-dependency-names", mode: "deny-additions" },
  ...{ includeDevDependencies: true, includeOptionalDependencies: true },
  includePeerDependencies: true,
};

test("cw policy: off by default, pinned, refreshed only after a yes, strict refused", () => {
  const w = world({ files: { "package.json": "{}" } });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: w.root,
    });
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const publish = (revision: number, rules: object[]) =>
    w.setState((state) => {
      const repo = state.repos["octocat/demo"];
      assert.ok(repo);
      const policy = { schemaVersion: 1, revision, repository: "octocat/demo", rules };
      repo.contents = { ".github/cutwater-policy.json": JSON.stringify(policy) };
    });
  const run = (sub: string, ...extra: string[]) => w.cli(["policy", sub, "--issue", "1", ...extra]);
  assert.match(run("check").stdout, /NOT_CONFIGURED/);
  publish(1, [rule]);
  assert.equal(run("pin", "--dry-run").code, 0);
  assert.equal(run("check").code, 4, "a dry run pins nothing");
  assert.equal(run("pin").code, 0);
  assert.match(run("pin").stdout, /unchanged/);
  assert.equal(run("check").code, 0);
  assert.equal(run("check", "--strict").code, 3);
  publish(2, [{ ...rule, includePeerDependencies: false }]);
  assert.equal(run("check").code, 4);
  assert.equal(run("pin").code, 4);
  const gate = run("refresh");
  assert.equal(gate.code, 2);
  assert.match(gate.stdout, /looser: deps: includePeerDependencies is now false/);
  assert.equal(run("refresh", "--yes", "policy-refresh").code, 0);
  assert.equal(run("check").code, 0);
  publish(1, [rule]);
  assert.equal(run("refresh", "--yes", "policy-refresh").code, 4);
});
