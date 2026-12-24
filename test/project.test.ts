// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultAnswers, type Answers, type ProjectAnswers } from "../src/lib/answers.ts";
import { detect } from "../src/lib/detect.ts";
import { CutwaterError } from "../src/lib/errors.ts";
import { assertAllowed, graphql, isMutating } from "../src/lib/exec.ts";
import { GRAPHQL } from "../src/lib/graphql.ts";
import { readManifest, type Manifest } from "../src/lib/manifest.ts";
import { ensureProject, planProject } from "../src/lib/project.ts";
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

// ── project ensure ─────────────────────────────────────────────────────────

const ALL = (plan: { entries: { id: string }[] }) => new Set(plan.entries.map((e) => e.id));
const writes = (made: Sandbox) =>
  made.state.calls.filter((args) => args[0] === "project" && MUTATING(args)).length;

test("ensure creates, links and completes the board, then verifies it", async () => {
  const made = box();
  const plan = await planned(made, answersWith({ fields: ["status", "priority", "size"] }));
  const waiting = await ensureProject(made.ctx, plan, null, null);
  assert.equal(waiting.status, "needs-confirmation");
  assert.deepEqual(waiting.pendingConfirmation, ["project-create", "project-link"]);
  assert.equal(writes(made), 0);

  const done = await ensureProject(made.ctx, plan, null, ALL(plan));
  assert.equal(done.status, "applied", done.error?.message ?? "");
  const project = made.state.projects.octocat?.[0];
  assert.deepEqual(project?.linkedRepos, [REPO]);
  assert.deepEqual(
    project.fields.find((f) => f.name === "Status")?.options.map((o) => o.name),
    ["Todo", "In Progress", "In Review", "Blocked", "Done"],
  );
  assert.equal(done.manifestProject?.adopted, false);
  assert.deepEqual(Object.keys(done.manifestProject.fields.priority?.options ?? {}), [
    ...["p0", "p1", "p2", "p3"],
  ]);
  assert.ok(done.followUps.length > 0);
});

test("adding options keeps the ids, and so the values, of the existing ones", async () => {
  const made = box();
  const project = board(made.state, "Roadmap");
  const status = project.fields.find((f) => f.name === "Status");
  assert.ok(status);
  const before = status.options.map((o) => o.id);
  project.items.push({
    ...{ id: "I", contentUrl: "u", fieldValues: { [status.id]: before[1] ?? "" } },
  });
  const plan = await planned(made, answersWith({ mode: "adopt", number: 1 }));
  const done = await ensureProject(made.ctx, plan, null, ALL(plan));
  assert.equal(done.status, "applied", done.error?.message ?? "");
  assert.equal(done.manifestProject?.adopted, true);
  for (const id of before) assert.ok(status.options.some((o) => o.id === id));
  assert.equal(project.items[0]?.fieldValues[status.id], before[1]);
});

test("declining the board stops everything; declining options leaves them out", async () => {
  const made = box();
  board(made.state, "Roadmap");
  const plan = await planned(made, answersWith({ mode: "adopt", number: 1 }));
  const none = await ensureProject(made.ctx, plan, null, new Set());
  assert.equal(none.status, "declined");
  assert.equal(none.manifestProject, null);
  assert.equal(writes(made), 1, "only the test's own create");
  const some = await ensureProject(
    made.ctx,
    plan,
    null,
    new Set(["project-adopt", "project-link"]),
  );
  assert.equal(some.status, "applied", some.error?.message ?? "");
  assert.deepEqual(Object.keys(some.manifestProject?.fields.status.options ?? {}), [
    ...["todo", "inProgress", "done"],
  ]);
});

test("a board that changed after planning is a conflict, not a duplicate", async () => {
  const made = box();
  const plan = await planned(made, answersWith());
  board(made.state);
  const result = await ensureProject(made.ctx, plan, null, ALL(plan));
  assert.equal(result.status, "conflict");
  assert.equal(made.state.projects.octocat?.length, 1);

  const adopt = await planned(made, answersWith());
  handle(made.state, [
    ...["project", "field-create", "1", "--owner", "octocat", "--name", "Priority"],
    ...["--data-type", "SINGLE_SELECT", "--single-select-options", "P0,P1,P2,P3"],
  ]);
  const met = await ensureProject(made.ctx, adopt, null, ALL(adopt));
  assert.equal(
    met.results.find((r) => r.id === "project-field-create:priority")?.result,
    "already-current",
  );
  assert.equal(met.status, "applied", met.error?.message ?? "");
});

test("a lost response to a create is looked up, never repeated", async () => {
  const made = box();
  const plan = await planned(made, answersWith());
  made.state.lostResponses = [
    { match: "project create", times: 1 },
    { match: "project field-create", times: 1 },
    { match: "api graphql", times: 1 },
  ];
  const done = await ensureProject(made.ctx, plan, null, ALL(plan));
  assert.equal(done.status, "applied", done.error?.message ?? "");
  assert.equal(made.state.projects.octocat?.length, 1);
});

function projectWorld() {
  const w = world();
  w.setState((state) => void (state.scopes = ["repo", "workflow", "project"]));
  const files = prepare(w, (answers) => {
    answers.project = answersWith().project;
    answers.ci = [];
  });
  assert.equal(w.cli(["apply", "--plan", files.plan, "--yes", "none"]).code, 0);
  const replan = () =>
    assert.equal(w.cli(["plan", "--answers", files.answers, "--out", files.plan]).code, 0);
  const ensure = (...flags: string[]) =>
    w.cli(["project", "ensure", "--plan", files.plan, "--json", ...flags]);
  return { w, replan, ensure };
}
const YES = ["--yes", "project-create,project-adopt,project-link,project-field-options:status"];

test("cw project ensure: gate, dry run, manifest last, and a second run changes nothing", () => {
  const { w, replan, ensure } = projectWorld();
  const before = readManifest(w.root).manifest;
  assert.equal(before?.project, undefined);
  assert.equal(ensure().code, 2);
  const calls = w.ghCalls().filter(MUTATING).length;
  assert.equal(ensure("--dry-run").code, 0);
  assert.equal(w.ghCalls().filter(MUTATING).length, calls);
  const first = ensure(...YES);
  assert.equal(first.code, 0, first.stderr + first.stdout);
  const manifest = readManifest(w.root).manifest;
  assert.equal(manifest?.project?.number, 1);
  assert.equal(manifest.schemaVersion, 2);

  replan();
  const text = JSON.stringify(manifest);
  const count = w.ghCalls().filter(MUTATING).length;
  const second = ensure();
  assert.equal(second.code, 0, second.stderr);
  assert.equal((second.json() as { status: string }).status, "no-changes");
  assert.equal(w.ghCalls().filter(MUTATING).length, count);
  assert.equal(JSON.stringify(readManifest(w.root).manifest), text);
});

test("a failure at field-create reports the board; planning again resumes with one board", () => {
  const { w, replan, ensure } = projectWorld();
  w.setState((state) => {
    state.failures.push({ match: "project field-create", times: 1, stderr: "HTTP 422: no" });
  });
  const failed = ensure(...YES);
  assert.notEqual(failed.code, 0);
  const report = failed.json() as { status: string; project: { number: number } };
  assert.equal(report.status, "failed");
  assert.equal(report.project.number, 1);
  assert.equal(readManifest(w.root).manifest?.project, undefined);
  replan();
  const resumed = ensure(...YES);
  assert.equal(resumed.code, 0, resumed.stdout);
  assert.equal(w.state().projects.octocat?.length, 1);
  assert.equal(readManifest(w.root).manifest?.project?.number, 1);
});

test("cw project ensure needs the project scope", () => {
  const { w, ensure } = projectWorld();
  w.setState((state) => void (state.scopes = ["repo", "read:project"]));
  assert.equal(ensure(...YES).code, 3);
});

// ── audit A18 ──────────────────────────────────────────────────────────────

test("A18 checks the recorded board live, by id, and never writes", () => {
  const { w, ensure } = projectWorld();
  const a18 = (...flags: string[]) => {
    const report = w.cli(["audit", "--json", ...flags]).json() as {
      items: { id: string; status: string; required: boolean; detail: string }[];
    };
    const item = report.items.find((entry) => entry.id === "A18");
    assert.ok(item);
    return item;
  };
  const change = (mutate: (project: FakeProject) => void) => {
    const saved = JSON.stringify(w.state());
    w.setState((state) => {
      const project = state.projects.octocat?.[0];
      if (project) mutate(project);
    });
    const item = a18();
    w.setState((state) => Object.assign(state, JSON.parse(saved)));
    return item;
  };
  assert.equal(a18().status, "n/a");
  assert.equal(ensure(...YES).code, 0);
  const count = w.ghCalls().filter(MUTATING).length;
  assert.equal(a18().status, "pass");
  const renamed = change((project) => {
    const priority = project.fields.find((f) => f.name === "Priority");
    if (priority) priority.name = "Prio";
  });
  assert.equal(renamed.status, "pass");
  assert.match(renamed.detail, /renamed: "Priority" → "Prio"/);
  const cases: [RegExp, (project: FakeProject) => void][] = [
    [/no longer exists/, (project) => void (project.number = 9)],
    [/is closed/, (project) => void (project.closed = true)],
    [/not linked/, (project) => void (project.linkedRepos = [])],
    [/different board/, (project) => void (project.id = "PVT_new")],
    [
      /missing on the board: the Status option Done, the Priority field/,
      (project) => {
        project.fields = project.fields.filter((f) => f.name !== "Priority");
        project.fields.find((f) => f.name === "Status")?.options.pop();
      },
    ],
  ];
  for (const [detail, mutate] of cases) {
    const item = change(mutate);
    assert.equal(item.status, "fail");
    assert.equal(item.required, true);
    assert.match(item.detail, detail);
  }
  assert.equal(a18("--offline").status, "unknown");
  w.setState((state) => void (state.scopes = ["repo", "workflow"]));
  const blind = a18();
  assert.equal(blind.status, "unknown");
  assert.equal(blind.required, false);
  assert.match(blind.detail, /gh auth refresh -s project/);
  assert.equal(w.ghCalls().filter(MUTATING).length, count);
});
