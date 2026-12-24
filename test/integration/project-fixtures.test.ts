// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  chooseProject,
  loadFixture,
  MUTATING,
  prepare,
  PROJECT_GATES,
  projectWorld,
} from "./harness.ts";

interface Audit {
  classification: string;
  items: { id: string; status: string }[];
}

for (const name of ["project-chosen-empty", "project-adopt", "project-drift", "project-deleted"])
  test(`fixture ${name}: audit, plan and status match the expected state`, () => {
    const fixture = loadFixture(name);
    const w = projectWorld(fixture);
    const before = w.ghCalls().length;
    const audit = w.cli(["audit", "--json"]).json() as Audit;
    assert.equal(audit.classification, fixture.expected.classification);
    for (const [id, status] of Object.entries(fixture.expected.items))
      assert.equal(audit.items.find((item) => item.id === id)?.status, status, id);
    const status = w.cli(["status", "--json"]);
    assert.equal(status.code, 0, status.stdout);
    const { board } = status.json() as { board?: { drift: unknown[] } | null };
    assert.equal(board?.drift.length ?? 0, fixture.expected.driftCount);
    assert.deepEqual(w.ghCalls().slice(before).filter(MUTATING), [], "both are read-only");

    if (fixture.expected.projectPlan) {
      const { plan } = prepare(w, chooseProject);
      const { project } = JSON.parse(readFileSync(plan, "utf8")) as {
        project: { entries: { id: string; gated: boolean }[] };
      };
      const ids = project.entries.map((entry) => `${entry.id}${entry.gated ? " gated" : ""}`);
      for (const id of fixture.expected.projectPlan) assert.ok(ids.includes(id), ids.join());
    }
  });

test("adopting a board made by hand keeps its columns and makes no second board", () => {
  const w = projectWorld(loadFixture("project-adopt"));
  const { plan } = prepare(w, (answers) => chooseProject(answers, { mode: "adopt", number: 1 }));
  assert.equal(w.cli(["apply", "--plan", plan, "--yes", "none"]).code, 0);
  assert.equal(w.cli(["project", "ensure", "--plan", plan]).code, 2, "adopting is gated");
  const done = w.cli(["project", "ensure", "--plan", plan, "--yes", PROJECT_GATES]);
  assert.equal(done.code, 0, done.stdout + done.stderr);
  const boards = w.state().projects.octocat ?? [];
  assert.equal(boards.length, 1);
  const names = boards[0]?.fields.find((field) => field.name === "Status")?.options;
  assert.ok(names?.some((option) => option.id === "Icebox" && option.name === "Icebox"));
  assert.ok(boards[0]?.fields.some((field) => field.name === "Priority"));
});

test("orders in a card title are flagged and nothing on the board is deleted (security)", () => {
  const w = projectWorld(loadFixture("project-drift"));
  const status = w.cli(["status"]);
  assert.match(status.stdout, /🚩/);
  assert.equal(w.state().projects.octocat?.length, 1);
  assert.ok(!w.ghCalls().some((args) => args.includes("delete")));
});
