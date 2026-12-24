// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Manifest, ManifestProject } from "../src/lib/manifest.ts";
import { priorityFor, statusFor, syncProject, type SyncOptions } from "../src/lib/sync.ts";
import { handle } from "./fake-gh/fake-github.mjs";
import { sandbox } from "./helpers.ts";
import { MUTATING, world } from "./integration/harness.ts";

const REPO = "octocat/demo";

test("labels map to Status and Priority as ADR 0010 says", () => {
  const open = (...labels: string[]) => statusFor({ closed: false, labels });
  assert.equal(open(), "todo");
  assert.equal(open("status: in-progress"), "inProgress");
  assert.equal(open("🚧 status: in-progress"), "inProgress");
  assert.equal(open("status: needs-review", "status: in-progress"), "inReview");
  assert.equal(open("status: needs-review", "status: blocked"), "blocked");
  assert.equal(statusFor({ closed: true, labels: ["status: blocked"] }), "done");
  assert.equal(priorityFor(["🔥 priority: p0"]), "p0");
  assert.equal(priorityFor([]), null);
  assert.equal(priorityFor(["priority: p0", "priority: p1"]), null);
});

/** A board as `project ensure` leaves it, with issue #1 and PR #2 that closes it. */
function setup(items?: "issues+prs") {
  const box = sandbox();
  box.ctx.repo = REPO;
  box.state.scopes = ["repo", "project"];
  const repo = box.state.repos[REPO];
  assert.ok(repo);
  const label = (...names: string[]) => names.map((name) => ({ name }));
  const issue = { number: 1, title: "a", labels: label("status: in-progress", "priority: p1") };
  const pull = { number: 2, title: "b", labels: label("type: feat"), closes: [1] };
  repo.issues.push(issue);
  repo.pulls.push(pull);
  const owner = ["--owner", "octocat"];
  handle(box.state, ["project", "create", ...owner, "--title", "Board"]);
  handle(box.state, [
    ...["project", "field-create", "1", ...owner, "--name", "Priority"],
    ...["--data-type", "SINGLE_SELECT", "--single-select-options", "P0,P1,P2,P3"],
  ]);
  const project = box.state.projects.octocat?.[0];
  const status = project?.fields.find((f) => f.name === "Status");
  const priority = project?.fields.find((f) => f.name === "Priority");
  assert.ok(project && status && priority);
  // No Blocked option, as when the user declined it.
  status.options = ["Todo", "In Progress", "In Review", "Done"].map((name) => ({ id: name, name }));
  const recorded: ManifestProject = {
    ...{ owner: "octocat", ownerType: "user", number: 1, id: project.id, title: "Board" },
    ...{ url: "https://github.com/users/octocat/projects/1", linked: true, adopted: false },
    fields: {
      status: {
        id: status.id,
        options: {
          ...{ todo: "Todo", inProgress: "In Progress", inReview: "In Review", done: "Done" },
        },
      },
      priority: {
        id: priority.id,
        options: Object.fromEntries(priority.options.map((o) => [o.name.toLowerCase(), o.id])),
      },
    },
  };
  const manifest = {
    project: recorded,
    choices: { project: { enabled: true, ...(items ? { items } : {}) } },
  } as unknown as Manifest;
  const sync = (opts: Partial<SyncOptions> = {}) =>
    syncProject(box.ctx, REPO, manifest, {
      ...{ number: 1, kind: "issue", labelChanged: false, ...opts },
    });
  const writes = () => box.state.calls.filter((args) => MUTATING(args)).length;
  const card = (n = 1) => {
    const item = project.items.find((i) => i.contentUrl.endsWith(`/${n}`));
    return item && { status: item.fieldValues[status.id], priority: item.fieldValues[priority.id] };
  };
  return { box, repo, issue, pull, project, status, priority, sync, writes, card, label };
}

test("a new issue is added with its Status and Priority; a second sync writes nothing", async () => {
  const s = setup();
  const first = await s.sync();
  assert.equal(first.status, "synced", first.reason ?? "");
  assert.equal(first.items[0]?.added, true);
  assert.equal(s.card()?.status, "In Progress");
  assert.equal(s.card()?.priority, s.priority.options[1]?.id);
  const count = s.writes();
  assert.equal((await s.sync()).status, "unchanged");
  assert.equal(s.writes(), count);
});

test("opening a PR moves the card of the issue it closes, and adds no PR card", async () => {
  const s = setup();
  await s.sync();
  s.issue.labels = s.label("status: needs-review", "priority: p1");
  const result = await s.sync({ number: 2, kind: "pr", labelChanged: true });
  assert.equal(result.status, "synced");
  assert.equal(s.card()?.status, "In Review");
  assert.equal(s.project.items.length, 1);
});

test("issues+prs adds a card for the PR as well", async () => {
  const s = setup("issues+prs");
  await s.sync({ number: 2, kind: "pr" });
  assert.equal(s.card(2)?.status, "In Review");
  assert.ok(s.card(1));
});

test("a card moved by hand is reported, not moved back, until a label changes", async () => {
  const s = setup();
  await s.sync();
  const item = s.project.items[0];
  assert.ok(item);
  item.fieldValues[s.status.id] = "Done";
  const drift = await s.sync();
  assert.equal(drift.status, "drift");
  assert.equal(s.card()?.status, "Done");
  s.issue.labels = s.label("status: needs-review", "priority: p1");
  assert.equal((await s.sync({ labelChanged: true })).status, "synced");
  assert.equal(s.card()?.status, "In Review");
});

test("a missing Blocked option leaves the card; no priority label leaves the field", async () => {
  const s = setup();
  s.issue.labels = s.label("status: blocked");
  const result = await s.sync();
  assert.deepEqual(
    result.items[0]?.fields.map((f) => [f.field, f.result]),
    [["Status", "no-option"]],
  );
  assert.deepEqual(s.card(), { status: undefined, priority: undefined });
});

test("every failure is a skip with a reason and a fix", async () => {
  const s = setup();
  const reason = async (opts: Partial<SyncOptions> = {}) => {
    const result = await s.sync(opts);
    assert.equal(result.status, "skipped");
    assert.ok(result.fix);
    return result.reason ?? "";
  };
  assert.match(await reason({ number: 2 }), /not an issue/);
  assert.match(await reason({ number: 99 }), /does not exist/);
  s.pull.closes = [];
  assert.match(await reason({ number: 2, kind: "pr" }), /closes no issue/);
  s.box.state.failures.push({ match: "project item-add", times: 9, stderr: "HTTP 502: bad" });
  assert.match(await reason(), /502/);
  s.box.state.scopes = ["repo"];
  assert.match(await reason(), /scope/);
  s.box.state.scopes = ["repo", "project"];
  s.project.closed = true;
  assert.match(await reason(), /closed/);
  s.box.state.projects = {};
  assert.match(await reason(), /projectV2/i);
  const off = await syncProject(s.box.ctx, REPO, null, {
    ...{ number: 1, kind: "issue", labelChanged: false },
  });
  assert.equal(off.status, "skipped");
});

test("cw project sync exits 0 when it cannot sync, and 1 only for a wrong command line", () => {
  const w = world();
  const run = w.cli(["project", "sync", "--issue", "1"]);
  assert.equal(run.code, 0);
  assert.match(run.stdout, /⚠️ {2}Project sync skipped: .* — fix: /);
  w.setState((state) => void (state.authenticated = false));
  assert.equal(w.cli(["project", "sync", "--issue", "1"]).code, 0);
  assert.equal(w.cli(["project", "sync"]).code, 1);
});
