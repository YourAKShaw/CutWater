// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultAnswers, type Answers, type ProjectAnswers } from "../src/lib/answers.ts";
import { detect } from "../src/lib/detect.ts";
import { CutwaterError } from "../src/lib/errors.ts";
import { assertAllowed, graphql, isMutating } from "../src/lib/exec.ts";
import { GRAPHQL } from "../src/lib/graphql.ts";
import type { Manifest } from "../src/lib/manifest.ts";
import { planProject } from "../src/lib/project.ts";
import { handle, type FakeProject } from "./fake-gh/fake-github.mjs";
import { sandbox, tempDir, type Sandbox } from "./helpers.ts";
import { MUTATING, prepare, world } from "./integration/harness.ts";

const REPO = "octocat/demo";
const TITLE = "demo Development";

function box() {
  const made = sandbox();
  made.ctx.repo = REPO;
  made.state.scopes = ["repo", "project"];
  return made;
}

function answersWith(project: Partial<ProjectAnswers> = {}): Answers {
  const { answers } = defaultAnswers({
    detection: detect(tempDir()),
    login: "octocat",
    repo: REPO,
    remoteExists: true,
    isEmpty: false,
    defaultBranch: "main",
    year: "2026",
  });
  return {
    ...answers,
    project: {
      ...{ enabled: true, mode: "create" as const, title: TITLE, owner: "octocat" },
      ...{ fields: ["status", "priority"] as ProjectAnswers["fields"], seed: false },
      ...project,
    },
  };
}

/** Create a board on the fake GitHub the way gh would. */
function board(state: Sandbox["state"], title = TITLE): FakeProject {
  handle(state, ["project", "create", "--owner", "octocat", "--title", title]);
  const project = state.projects.octocat?.at(-1);
  assert.ok(project);
  return project;
}

const setOptions = (project: FakeProject, field: string, names: string[]) => {
  const found = project.fields.find((f) => f.name === field);
  assert.ok(found);
  found.options = names.map((name, i) => ({ id: `${field}-${i}`, name }));
};

const planned = async (made: Sandbox, answers: Answers, manifest: Manifest | null = null) => {
  const plan = await planProject(made.ctx, answers, manifest, { repoExists: true });
  assert.ok(plan);
  return plan;
};
const ids = (plan: { entries: { id: string; gated: boolean }[] }) =>
  plan.entries.map((entry) => `${entry.id}${entry.gated ? " gated" : ""}`);

test("Projects off means no project plan", async () => {
  const made = box();
  const answers = answersWith({ enabled: false });
  assert.equal(await planProject(made.ctx, answers, null, { repoExists: true }), null);
});

test("a fresh board is created, linked and completed under one yes for the board", async () => {
  const made = box();
  const plan = await planned(made, answersWith({ fields: ["status", "priority", "target-date"] }));
  assert.equal(plan.blocked, null);
  assert.deepEqual(ids(plan), [
    "project-create gated",
    "project-link gated",
    "project-field-options:status",
    "project-field-create:priority",
    "project-field-create:target-date",
  ]);
  assert.deepEqual(plan.entries[2]?.addOptions, ["In Review", "Blocked"]);
  assert.deepEqual(made.state.projects.octocat ?? [], []);
});

test("adopting a board that already matches asks only about adopting it", async () => {
  const made = box();
  const project = board(made.state, "Roadmap");
  project.linkedRepos.push(REPO);
  setOptions(project, "Status", ["todo", "In progress", "In Review", "Blocked", "Done"]);
  handle(made.state, [
    ...["project", "field-create", "1", "--owner", "octocat", "--name", "priority"],
    ...["--data-type", "SINGLE_SELECT", "--single-select-options", "P0,P1,P2,P3"],
  ]);
  const plan = await planned(made, answersWith({ mode: "adopt", number: 1 }));
  assert.deepEqual(ids(plan), ["project-adopt gated"]);
});

test("adopting a board without some options asks before adding them", async () => {
  const made = box();
  board(made.state, "Roadmap");
  const plan = await planned(made, answersWith({ mode: "adopt", number: 1 }));
  assert.deepEqual(ids(plan), [
    "project-adopt gated",
    "project-link gated",
    "project-field-options:status gated",
    "project-field-create:priority",
  ]);
});

test("a field of another type is a conflict, never resolved by cutwater", async () => {
  const made = box();
  const project = board(made.state, "Roadmap");
  project.fields.push({ id: "F", name: "Priority", dataType: "TEXT", options: [] });
  const plan = await planned(made, answersWith({ mode: "adopt", number: 1 }));
  const conflict = plan.entries.find((entry) => entry.action === "conflict");
  assert.equal(conflict?.id, "project-conflict:priority");
  assert.match(conflict?.reason ?? "", /type TEXT, but Priority needs SINGLE_SELECT/);
});

test("a board with the chosen title is offered for adoption; several are a conflict", async () => {
  const made = box();
  board(made.state);
  const one = await planned(made, answersWith());
  assert.equal(one.entries[0]?.id, "project-adopt");
  assert.match(one.entries[0]?.reason ?? "", /adopt it, or change project\.title/);
  board(made.state);
  const two = await planned(made, answersWith());
  assert.deepEqual(ids(two), ["project-conflict:title"]);
  assert.match(two.entries[0]?.reason ?? "", /#1, #2/);
});

test("a missing or closed board to adopt is a conflict", async () => {
  const made = box();
  const answers = answersWith({ mode: "adopt", number: 1 });
  assert.deepEqual(ids(await planned(made, answers)), ["project-conflict:missing"]);
  board(made.state).closed = true;
  assert.deepEqual(ids(await planned(made, answers)), ["project-conflict:closed"]);
});

test("without the project scope the plan is blocked with the fix, not broken", async () => {
  const made = box();
  made.state.scopes = ["repo"];
  const plan = await planned(made, answersWith());
  assert.equal(plan.blocked?.code, "SCOPE_PROJECT");
  assert.match(plan.blocked?.remediation ?? "", /gh auth refresh -s project/);
  const offline = await planProject(made.ctx, answersWith(), null, {
    ...{ offline: true, repoExists: true },
  });
  assert.equal(offline?.blocked?.code, "OFFLINE");
});

test("GraphQL is limited to registered documents with verified ids (security)", async () => {
  const args = ["api", "graphql", "--input", "-"];
  const scope = { projectIds: new Set(["PVT_ok"]), projectFieldIds: new Set(["F_ok"]) };
  const allow = (query: string, variables: object, extra: object = {}) =>
    assertAllowed("gh", args, REPO, {
      ...scope,
      input: JSON.stringify({ query, variables, ...extra }),
    });
  const read = GRAPHQL.projectFields.document;
  const write = GRAPHQL.updateFieldOptions.document;
  allow(read, { id: "PVT_ok" });
  allow(write, { fieldId: "F_ok", options: [] });
  const refused = (run: () => void) =>
    assert.throws(run, (e: unknown) => e instanceof CutwaterError && e.code === "FORBIDDEN");
  refused(() => allow(read, { id: "PVT_other" }));
  refused(() => allow(write, { fieldId: "F_other", options: [] }));
  refused(() => allow(`${read} `, { id: "PVT_ok" }));
  refused(() => allow("mutation{deleteProjectV2(input:{})}", {}));
  refused(() => allow(read, { id: "PVT_ok" }, { operationName: "x" }));
  refused(() => assertAllowed("gh", args, REPO, scope));
  refused(() => assertAllowed("gh", ["api", "graphql", "-f", `query=${read}`], REPO, scope));
  assert.equal(isMutating("gh", args, JSON.stringify({ query: read, variables: {} })), false);
  assert.equal(isMutating("gh", args, JSON.stringify({ query: write, variables: {} })), true);
  await assert.rejects(graphql(box().ctx, "projectFields", { id: "PVT_x" }), /not verified/);
});

test("cw plan shows the Projects section and writes nothing", () => {
  const w = world();
  w.setState((state) => void (state.scopes = ["repo", "workflow", "project"]));
  const { plan } = prepare(w, (answers) => {
    answers.project = answersWith().project;
  });
  const answers = plan.replace("plan.json", "answers.json");
  const shown = w.cli(["plan", "--answers", answers]);
  assert.match(shown.stdout, /Projects \(octocat\):\n {2}create +project-create 🔒 needs yes/);
  assert.match(shown.stdout, /project ensure --plan/);
  assert.equal(w.ghCalls().filter(MUTATING).length, 0);
});
