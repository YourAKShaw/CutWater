// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { priorityFor, statusFor, syncProject, type SyncOptions } from "../src/lib/sync.ts";
import { boardSetup as setup } from "./board-setup.ts";
import { world } from "./integration/harness.ts";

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
