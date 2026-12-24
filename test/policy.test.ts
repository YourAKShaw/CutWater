// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkDependencies } from "../src/lib/dependencies.ts";
import {
  diffPolicies,
  duplicateKey,
  guidance,
  lineageProblem,
  parsePolicy,
  resolvePolicy,
  type DependencyRule,
  type Policy,
} from "../src/lib/policy.ts";
import {
  checkLocalPolicy,
  checkPullPolicy,
  orUnknownPolicy,
  readRun,
  recordRun,
} from "../src/lib/policycheck.ts";
import { sandbox, writeFiles } from "./helpers.ts";
import { MUTATING } from "./integration/harness.ts";

const REPO = "octocat/demo";
const RULE: DependencyRule = {
  ...{ id: "dependencies.no-new-direct", kind: "npm-direct-dependency-names" },
  mode: "deny-additions",
  ...{ includeDevDependencies: true, includeOptionalDependencies: true },
  includePeerDependencies: true,
};
const POLICY: Policy = { schemaVersion: 1, revision: 7, repository: REPO, rules: [RULE] };
const text = (value: unknown) => JSON.stringify(value);
const parse = (value: string | object) =>
  parsePolicy(Buffer.from(typeof value === "string" ? value : text(value)), REPO);

test("a policy with anything unknown or ambiguous is refused (security)", () => {
  assert.deepEqual(parse(POLICY), POLICY);
  const bad: [string | object, RegExp][] = [
    [{ ...POLICY, extra: 1 }, /unknown property "extra"/],
    [{ ...POLICY, schemaVersion: 2 }, /schemaVersion/],
    [{ ...POLICY, revision: 0 }, /revision/],
    [{ ...POLICY, repository: "octocat/other" }, /repository must be/],
    [{ ...POLICY, rules: [] }, /1 to 50/],
    [{ ...POLICY, rules: [RULE, RULE] }, /used twice/],
    [{ ...POLICY, rules: [{ ...RULE, kind: "no-secrets" }] }, /cannot check/],
    [{ ...POLICY, rules: [{ ...RULE, mode: "warn" }] }, /cannot check/],
    [{ ...POLICY, rules: [{ ...RULE, includePeerDependencies: "no" }] }, /true or false/],
    [`\uFEFF${text(POLICY)}`, /byte order mark/],
    ["{", /not valid JSON/],
    [text(POLICY).replace('"revision":7', '"revision":7,"rev\\u0069sion":8'), /"revision" twice/],
    [`"${"x".repeat(70_000)}"`, /larger/],
  ];
  for (const [value, message] of bad) assert.throws(() => parse(value), message);
  assert.throws(() => parsePolicy(Buffer.from([0x22, 0xff, 0x22]), REPO), /UTF-8/);
});

test("duplicate keys are found at any depth, and only there", () => {
  assert.equal(duplicateKey('{"a":{"b":1},"c":[{"b":1},{"b":2}],"d":"a"}'), null);
  assert.equal(duplicateKey('{"a":[1,{"x":1,"y":"x","x":2}]}'), "x");
  assert.equal(duplicateKey('{"a":"{\\"a\\":1,","b":","}'), null);
});

const files = (entries: Record<string, unknown>) =>
  new Map(
    Object.entries(entries).map(([path, value]) => [
      path,
      Buffer.from(typeof value === "string" ? value : text(value)),
    ]),
  );
const check = (base: Record<string, unknown>, head: Record<string, unknown>, rule = RULE) => {
  const { status, evidence } = checkDependencies(rule, files(base), files(head));
  return `${status}: ${evidence.join("; ")}`;
};
const deps = (...names: string[]) => Object.fromEntries(names.map((name) => [name, "^1"]));
const ROOT = { "package.json": { dependencies: deps("express") } };

test("a new direct name is blocked in every section and every workspace", () => {
  assert.match(
    check(ROOT, { "package.json": { dependencies: deps("express", "axios") } }),
    /^BLOCKED: package\.json adds "axios"$/,
  );
  for (const section of ["devDependencies", "optionalDependencies", "peerDependencies"])
    assert.match(
      check(ROOT, { "package.json": { ...ROOT["package.json"], [section]: deps("axios") } }),
      /^BLOCKED/,
      section,
    );
  const quiet = { ...RULE, includeDevDependencies: false };
  assert.match(check(ROOT, { "package.json": { devDependencies: deps("axios") } }, quiet), /^PASS/);
  const workspace = { ...ROOT, "packages/b/package.json": { dependencies: deps("express") } };
  assert.match(check(ROOT, workspace), /^BLOCKED: packages\/b\/package\.json adds "express"/);
  const hidden = { ...ROOT, "node_modules/x/package.json": { dependencies: deps("evil") } };
  assert.match(check(ROOT, hidden), /^BLOCKED/);
});

test("upgrades, removals, section moves and moved packages are not additions", () => {
  assert.match(check(ROOT, { "package.json": { dependencies: { express: "^9" } } }), /^PASS/);
  assert.match(check(ROOT, { "package.json": {} }), /^PASS/);
  assert.match(check(ROOT, { "package.json": { devDependencies: deps("express") } }), /^PASS/);
  const moved = { name: "@o/a", dependencies: deps("express") };
  assert.match(check({ "old/package.json": moved }, { "new/package.json": moved }), /^PASS/);
  const twins = { "a/package.json": moved, "b/package.json": moved };
  assert.match(check(twins, { "new/package.json": moved }), /^BLOCKED/, "unclear which one moved");
});

test("what cannot be read or is not supported is never a pass", () => {
  const next = { "package.json": { dependencies: deps("express") } };
  assert.match(check(ROOT, { "package.json": "{" }), /^UNKNOWN/);
  assert.match(check(ROOT, { "package.json": '{"dependencies":{"a":"1","a":"2"}}' }), /^UNKNOWN/);
  assert.match(check(ROOT, { "package.json": { dependencies: ["axios"] } }), /^UNKNOWN/);
  for (const lock of ["pnpm-lock.yaml", "yarn.lock", "bun.lock"])
    assert.match(check(ROOT, { ...next, [lock]: "" }), /^UNSUPPORTED/, lock);
  const lock = (packages: object) => ({ ...next, "package-lock.json": { packages } });
  assert.match(check(ROOT, lock({ "": { dependencies: deps("express") } })), /^PASS/);
  assert.match(check(ROOT, lock({ "": { dependencies: deps("express", "axios") } })), /^UNKNOWN/);
  assert.match(check(ROOT, { ...next, "package-lock.json": { dependencies: {} } }), /^UNSUPPORTED/);
  const workspace = { "w/package.json": { dependencies: deps("express") } };
  const drift = { ...lock({ "": { dependencies: deps("express") }, w: {} }), ...workspace };
  assert.match(check({ ...ROOT, ...workspace }, drift), /^UNKNOWN: .*does not match w\/package/);
});

test("a changed policy is described by effect, and revisions only go up", () => {
  const looser = { ...POLICY, revision: 8, rules: [{ ...RULE, includeDevDependencies: false }] };
  assert.equal(diffPolicies(POLICY, looser).loosened.length, 1);
  assert.equal(diffPolicies(looser, POLICY).tightened.length, 1);
  assert.equal(lineageProblem(POLICY, looser), null);
  assert.match(lineageProblem(POLICY, { ...looser, revision: 7 }) ?? "", /still 7/);
  assert.match(lineageProblem(looser, POLICY) ?? "", /went back/);
  assert.equal(lineageProblem(POLICY, { ...POLICY }), null);
});

function setup() {
  const box = sandbox({ files: { "package.json": text(ROOT["package.json"]) } });
  box.ctx.repo = REPO;
  const repo = box.state.repos[REPO];
  assert.ok(repo);
  const publish = (policy: object | string) =>
    void (repo.contents = {
      ".github/cutwater-policy.json": typeof policy === "string" ? policy : text(policy),
    });
  publish(POLICY);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: box.root,
    });
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const local = async () => {
    const target = { repository: REPO, issue: 83, pr: null, enforcement: "local" as const };
    const result = await orUnknownPolicy(target, () =>
      checkLocalPolicy(box.ctx, { repo: REPO, issue: 83, branch: "main", root: box.root }),
    );
    return result.status;
  };
  const pin = async () => {
    const snapshot = await resolvePolicy(box.ctx, REPO, "main");
    assert.ok(snapshot);
    const run = await readRun(box.ctx, REPO, 83);
    return recordRun(box.ctx, REPO, 83, run, snapshot, "2026-12-24T00:00:00Z");
  };
  return { ...box, repo, publish, git, local, pin };
}

test("local: pin, block, and stop when the policy changes under the task", async () => {
  const s = setup();
  assert.equal(await s.local(), "STALE_POLICY", "no pin yet");
  const first = await s.pin();
  assert.equal(await s.local(), "PASS");
  // Uncommitted and untracked manifests count, and so does a policy edit in the branch: not at all.
  writeFileSync(join(s.root, "package.json"), text({ dependencies: deps("express", "axios") }));
  writeFiles(s.root, { ".github/cutwater-policy.json": "{}" });
  assert.equal(await s.local(), "BLOCKED");
  writeFileSync(join(s.root, "package.json"), text(ROOT["package.json"]));
  writeFiles(s.root, { "w/package.json": text({ dependencies: deps("x") }) });
  assert.equal(await s.local(), "BLOCKED");
  writeFiles(s.root, { "w/package.json": "{}" });
  s.repo.commit = "d".repeat(40);
  assert.equal(await s.local(), "PASS", "a new commit with the same policy is the same policy");
  s.publish(JSON.stringify(POLICY, null, 2));
  assert.equal(await s.local(), "STALE_POLICY", "formatting counts");
  const second = await s.pin();
  assert.equal(second.runId, first.runId);
  assert.deepEqual(
    second.events.map((event) => event.type),
    ["pinned", "refreshed"],
  );
  assert.deepEqual(second.events[0], first.events[0]);
  assert.equal(await s.local(), "PASS");
  s.publish("{");
  assert.equal(await s.local(), "UNKNOWN");
  s.repo.contents = {};
  assert.equal(await s.local(), "UNKNOWN", "a policy that vanished is not a pass");
});

test("pull request: judged by the default branch's policy, from GitHub's data", async () => {
  const s = setup();
  const head: Record<string, string> = { "package.json": text(ROOT["package.json"]) };
  s.repo.trees = { base: { ...head }, h1: head };
  s.repo.pullData = { 84: { ref: "x", heads: ["h1"], files: [] } };
  const verify = async () => {
    const target = { repository: REPO, issue: null, pr: 84, enforcement: "advisory" as const };
    return orUnknownPolicy(target, () => checkPullPolicy(s.ctx, REPO, 84, "main"));
  };
  const pass = await verify();
  assert.equal(pass.status, "PASS");
  assert.deepEqual([pass.baseSha, pass.headSha, pass.revision], ["base", "h1", 7]);
  head["package.json"] = text({ dependencies: deps("express", "axios") });
  head[".github/cutwater-policy.json"] = text({ ...POLICY, rules: [] });
  assert.equal((await verify()).status, "BLOCKED");
  head["package.json"] = text(ROOT["package.json"]);
  const pull = s.repo.pullData[84];
  assert.ok(pull);
  s.repo.trees.h2 = head;
  pull.heads = ["h1", "h2"];
  assert.equal((await verify()).status, "UNKNOWN");
  s.state.failures.push({ match: `api repos/${REPO}/git/trees`, times: 9, stderr: "HTTP 502" });
  assert.equal((await verify()).status, "UNKNOWN");
  s.repo.contents = {};
  assert.equal((await verify()).status, "NOT_CONFIGURED");
  assert.equal(s.state.calls.filter((args) => MUTATING(args)).length, 0);
});

test("the agent's text names the rule, its revision and what it does not find", async () => {
  const s = setup();
  const snapshot = await resolvePolicy(s.ctx, REPO, "main");
  assert.ok(snapshot);
  const lines = guidance(snapshot).join("\n");
  assert.match(lines, /revision 7/);
  assert.match(lines, /\[dependencies\.no-new-direct\].*peerDependencies.*not detected/);
});
