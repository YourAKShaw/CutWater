// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readManifest } from "../src/lib/manifest.ts";
import { validateSeeds } from "../src/lib/seed.ts";
import { MUTATING, prepare, world } from "./integration/harness.ts";

const REPO = "octocat/demo";
const seed = (key: string, extra: object = {}) => ({
  ...{ key, type: "feat", priority: "p2", title: `✨ feat(app): add ${key}` },
  body: {
    sections: {
      ...{ Context: "c", Goal: "g", Scope: ["s"], "Out of scope": ["o"], "Technical notes": "n" },
      ...{ "Acceptance criteria": ["a"], "Task checklist": ["t"] },
    },
  },
  ...extra,
});
const setup = seed("setup", { type: "chore", title: "🔧 chore(repo): set up the repository" });

test("the seed file needs stable unique keys, a setup issue and a small batch", () => {
  assert.deepEqual(
    validateSeeds({ seeds: [seed("a"), setup] }).map((s) => s.key),
    ["setup", "a"],
  );
  assert.throws(() => validateSeeds({ seeds: [seed("a")] }), /key "setup"/);
  assert.throws(() => validateSeeds({ seeds: [setup, seed("a"), seed("a")] }), /used twice/);
  assert.throws(() => validateSeeds({ seeds: [setup, seed("A b")] }), /kebab-case/);
  const many = Array.from({ length: 8 }, (_, i) => seed(`g${i}`));
  assert.throws(() => validateSeeds({ seeds: [setup, ...many] }), /at most 7 goals/);
  assert.throws(() => validateSeeds([]), /"seeds"/);
});

function seededWorld(wantsSeed = true) {
  const w = world();
  w.setState((state) => void (state.scopes = ["repo", "workflow", "project"]));
  const files = prepare(w, (answers) => {
    answers.project = {
      ...{ enabled: true, mode: "create", title: "Board", owner: "octocat" },
      ...{ fields: ["status", "priority"], seed: wantsSeed },
    };
  });
  assert.equal(w.cli(["apply", "--plan", files.plan, "--yes", "none"]).code, 0);
  const yes = "project-create,project-link";
  assert.equal(w.cli(["project", "ensure", "--plan", files.plan, "--yes", yes]).code, 0);
  const data = join(w.statePath, "..", "seeds.json");
  const write = (seeds: object[]) => writeFileSync(data, JSON.stringify({ seeds }));
  write([seed("login"), setup]);
  const run = (...flags: string[]) => w.cli(["issue", "seed", "--data", data, "--json", ...flags]);
  const issues = () => w.state().repos[REPO]?.issues ?? [];
  return { w, files, write, run, issues };
}

test("seeding is one gated batch of real issues on the board, and happens once", () => {
  const { w, files, run, issues } = seededWorld();
  assert.equal(run().code, 2);
  assert.equal(run("--dry-run").code, 0);
  assert.equal(issues().length, 0);
  const made = run("--yes", "seed");
  assert.equal(made.code, 0, made.stderr);
  assert.equal((made.json() as { setupIssue: number }).setupIssue, 1);
  assert.equal(issues().length, 2);
  const cards = w.state().projects.octocat?.[0];
  const statusField = cards?.fields.find((f) => f.name === "Status");
  assert.deepEqual(
    cards?.items.map((item) => {
      const id = item.fieldValues[statusField?.id ?? ""];
      return statusField?.options.find((o) => o.id === id)?.name;
    }),
    ["In Progress", "Todo"],
  );
  assert.equal(readManifest(w.root).manifest?.choices.project?.seeded, true);

  const count = w.ghCalls().filter(MUTATING).length;
  assert.equal((run("--yes", "seed").json() as { status: string }).status, "already-seeded");
  // Running setup again keeps the flag and changes nothing.
  assert.equal(w.cli(["plan", "--answers", files.answers, "--out", files.plan]).code, 0);
  assert.equal(w.cli(["apply", "--plan", files.plan, "--yes", "none"]).code, 0);
  assert.equal(readManifest(w.root).manifest?.choices.project?.seeded, true);
  assert.equal(w.ghCalls().filter(MUTATING).length, count);
});

test("a batch with one bad draft creates nothing", () => {
  const { write, run, issues } = seededWorld();
  write([setup, seed("login", { title: "no convention" })]);
  const result = run("--yes", "seed");
  assert.equal(result.code, 1);
  assert.match(result.stdout, /Seed \\"login/);
  assert.equal(issues().length, 0);
});

test("an interrupted batch resumes without a duplicate", () => {
  const { w, run, issues } = seededWorld();
  w.setState((state) => void (state.killCaller = `repos/${REPO}/issues --input`));
  assert.notEqual(run("--yes", "seed").code, 0);
  assert.equal(issues().length, 1);
  const resumed = run("--yes", "seed");
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(issues().length, 2);
  assert.equal(readManifest(w.root).manifest?.choices.project?.seeded, true);
});

test("seeding needs the user's choice", () => {
  const { run } = seededWorld(false);
  assert.equal(run("--yes", "seed").code, 1);
});
