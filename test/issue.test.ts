// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { CutwaterError } from "../src/lib/errors.ts";
import { assertAllowed } from "../src/lib/exec.ts";
import { status } from "../src/lib/github.ts";
import { createIssue, missingMetadata, prepareIssue, type IssueRequest } from "../src/lib/issue.ts";
import { desiredLabels } from "../src/lib/labels.ts";
import { sandbox, tempDir, writeFiles } from "./helpers.ts";
import { world } from "./integration/harness.ts";

const REPO = "octocat/demo";
const request = (extra: Partial<IssueRequest> = {}): IssueRequest => ({
  type: "feat",
  priority: "p1",
  title: "✨ feat(auth): add passkey sign-in",
  body: "## Context\n\nUsers forget passwords.\n",
  milestone: null,
  area: null,
  kind: null,
  status: "in-progress",
  assignee: "octocat",
  ...extra,
});

function ready(emoji = false) {
  const box = sandbox();
  box.ctx.repo = REPO;
  const repo = box.state.repos[REPO];
  assert.ok(repo);
  repo.labels = desiredLabels(emoji);
  return { ...box, repo };
}

const rejects = (promise: Promise<unknown>, message: RegExp, fix?: RegExp) =>
  assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CutwaterError);
    assert.match(error.message, message);
    if (fix) assert.match(error.remediation, fix);
    return true;
  });

test("missing or invalid metadata is refused before any write", async () => {
  const { ctx, repo } = ready();
  await rejects(prepareIssue(ctx, REPO, request({ priority: null })), /--priority is required/);
  await rejects(prepareIssue(ctx, REPO, request({ priority: "high" })), /Unknown priority/, /p0/);
  await rejects(prepareIssue(ctx, REPO, request({ type: "epic" })), /Unknown type/);
  await rejects(prepareIssue(ctx, REPO, request({ title: "add passkeys" })), /convention/);
  await rejects(prepareIssue(ctx, REPO, request({ type: "fix" })), /label is type: fix/);
  await rejects(prepareIssue(ctx, REPO, request({ body: " " })), /body is empty/);
  await rejects(prepareIssue(ctx, REPO, request({ area: "auth" })), /no label "area: auth"/);
  await rejects(
    prepareIssue(ctx, REPO, request({ body: `token ghp_${"a".repeat(36)}` })),
    /Possible secrets/,
  );
  repo.labels = [];
  await rejects(prepareIssue(ctx, REPO, request()), /no label "type: feat"/, /labels sync/);
  assert.equal(repo.issues.length, 0);
});

test("the milestone defaults to the only open one and is required when ambiguous", async () => {
  const { ctx, repo } = ready();
  const none = await prepareIssue(ctx, REPO, request());
  assert.equal(none.milestone, null);
  assert.match(none.notes.join(), /No milestone is open/);
  repo.milestones = [{ number: 1, title: "v1" }];
  assert.equal((await prepareIssue(ctx, REPO, request())).milestone?.title, "v1");
  repo.milestones.push({ number: 2, title: "v2" });
  await rejects(prepareIssue(ctx, REPO, request()), /2 milestones are open/, /"v1", "v2"/);
  const picked = await prepareIssue(ctx, REPO, request({ milestone: "v2" }));
  assert.equal(picked.milestone?.number, 2);
  await rejects(prepareIssue(ctx, REPO, request({ milestone: "v9" })), /No open milestone/);
});

test("creates one issue with every label, matching emoji label names", async () => {
  const { ctx, repo } = ready(true);
  repo.labels.push({ name: "area: auth", color: "ededed", description: "" });
  const prepared = await prepareIssue(ctx, REPO, request({ area: "auth" }));
  const created = await createIssue(ctx, REPO, prepared);
  assert.equal(created?.number, 1);
  assert.deepEqual(repo.issues[0]?.labels, [
    { name: "✨ type: feat" },
    { name: "🟠 priority: p1" },
    { name: "🚧 status: in-progress" },
    { name: "area: auth" },
  ]);
});

test("a lost response is reported as unknown and never resent", async () => {
  const { ctx, state, repo } = ready();
  state.lostResponses = [{ match: `repos/${REPO}/issues --input`, times: 1 }];
  const prepared = await prepareIssue(ctx, REPO, request());
  await rejects(createIssue(ctx, REPO, prepared), /unknown outcome/);
  assert.equal(repo.issues.length, 1);
});

test("the allowlist permits creating issues only, and only in the pinned repository", () => {
  const call = (method: string, path: string) => () =>
    assertAllowed("gh", ["api", "--method", method, path, "--input", "-"], REPO);
  assert.doesNotThrow(call("POST", `repos/${REPO}/issues`));
  assert.throws(call("POST", "repos/other/repo/issues"), /pinned/);
  for (const [method, path] of [
    ["PATCH", `repos/${REPO}/issues`],
    ["DELETE", `repos/${REPO}/issues`],
    ["PATCH", `repos/${REPO}/issues/1`],
    ["POST", `repos/${REPO}/issues/1/comments`],
  ] as const)
    assert.throws(call(method, path), /allowlist/);
});

test("status lists open issues with missing metadata", async () => {
  assert.deepEqual(missingMetadata({ labels: ["✨ type: feat"], milestone: null }, true), [
    "priority",
    "milestone",
  ]);
  const { ctx, repo } = ready();
  repo.issues.push(
    { number: 1, title: "a", url: "u", labels: [{ name: "type: feat" }] },
    { number: 2, title: "b", url: "u", labels: [{ name: "type: fix" }, { name: "priority: p2" }] },
  );
  const report = await status(ctx, REPO, "octocat");
  assert.deepEqual(report.incompleteIssues, [{ number: 1, missing: ["priority"] }]);
});

test("cw issue create: refusal, dry run, creation, and a bot assigns nobody", () => {
  const w = world();
  w.setState((state) => {
    const repo = state.repos[REPO];
    if (repo) repo.labels = desiredLabels(false);
  });
  const dir = tempDir();
  writeFiles(dir, { "body.md": "## Context\n\nWhy.\n" });
  const args = ["issue", "create", "--type", "feat", "--title", "✨ feat(auth): add passkeys"];
  args.push("--body-file", join(dir, "body.md"));
  const refused = w.cli(args);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /--priority is required/);
  assert.equal(w.cli([...args, "--priority", "p2", "--dry-run"]).code, 0);
  assert.equal(w.state().repos[REPO]?.issues.length, 0);
  const made = w.cli([...args, "--priority", "p2", "--json"]).json() as { assignee: string };
  assert.equal(made.assignee, "octocat");
  w.setState((state) => {
    state.login = "my-app[bot]";
    state.appToken = true;
  });
  const bot = w.cli([...args, "--priority", "p2", "--json"]).json() as { assignee: null };
  assert.equal(bot.assignee, null);
  assert.equal(w.state().repos[REPO]?.issues.length, 2);
});
