// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

// The fake gh's Projects model (#12), checked against the spike's samples.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { handle, newRepo, newState, type FakeState } from "./fake-gh/fake-github.mjs";

const SAMPLES = join(import.meta.dirname, "fake-gh", "samples", "projects");
const sample = (name: string): unknown => JSON.parse(readFileSync(join(SAMPLES, name), "utf8"));
const sampleText = (name: string): string => readFileSync(join(SAMPLES, name), "utf8").trim();

function world(): FakeState {
  const state = newState({ scopes: ["repo", "project"] });
  state.repos["octocat/demo"] = newRepo({
    issues: [
      {
        number: 6,
        title: "First issue",
        labels: [{ name: "type: docs" }],
        assignees: [{ login: "octocat" }],
      },
    ],
    pulls: [{ number: 7, title: "First PR" }],
  });
  return state;
}

function gh(state: FakeState, ...args: string[]) {
  const result = handle(state, args);
  return { ...result, data: result.code === 0 && result.stdout ? JSON.parse(result.stdout) : null };
}

/** The same keys, recursively, as a recorded sample. */
function sameShape(actual: unknown, expected: unknown, path = "$"): void {
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path} is an array`);
    if (expected.length > 0 && actual.length > 0) sameShape(actual[0], expected[0], `${path}[0]`);
    return;
  }
  if (expected !== null && typeof expected === "object") {
    assert.ok(actual !== null && typeof actual === "object", `${path} is an object`);
    assert.deepEqual(
      Object.keys(actual as object).sort(),
      Object.keys(expected).sort(),
      `${path} keys`,
    );
    for (const [key, value] of Object.entries(expected))
      sameShape((actual as Record<string, unknown>)[key], value, `${path}.${key}`);
    return;
  }
  assert.equal(typeof actual, typeof expected, `${path} type`);
}

function create(state: FakeState, title = "Board") {
  return gh(state, "project", "create", "--owner", "@me", "--title", title, "--format", "json");
}

test("create, view and list match the recorded shapes", () => {
  const state = world();
  assert.deepEqual(
    gh(state, "project", "list", "--owner", "@me", "--format", "json").data,
    sample("list.json"),
  );
  const created = create(state);
  sameShape(created.data, sample("create.json"));
  assert.equal(created.data.number, 1);
  assert.equal(created.data.fields.totalCount, 13);
  assert.equal(created.data.owner.type, "User");
  assert.equal(created.data.url, "https://github.com/users/octocat/projects/1");
  const viewed = gh(state, "project", "view", "1", "--owner", "octocat", "--format", "json");
  assert.deepEqual(viewed.data, created.data);
  const listed = gh(state, "project", "list", "--owner", "octocat", "--format", "json");
  assert.equal(listed.data.totalCount, 1);
  sameShape(listed.data.projects[0], sample("view.json"));
});

test("create is not idempotent, and a missing project fails as recorded", () => {
  const state = world();
  create(state);
  assert.equal(create(state).data.number, 2);
  const missing = gh(state, "project", "view", "999", "--owner", "octocat", "--format", "json");
  assert.equal(missing.code, 1);
  assert.equal(missing.stderr.trim(), sampleText("err-view-not-found.txt"));
  state.orgs = ["acme"];
  const org = gh(state, "project", "create", "--owner", "acme", "--title", "T", "--format", "json");
  assert.equal(org.data.owner.type, "Organization");
  assert.equal(org.data.url, "https://github.com/orgs/acme/projects/1");
});

test("a new project starts with the built-in fields, Status included", () => {
  const state = world();
  create(state);
  const fields = gh(state, "project", "field-list", "1", "--owner", "@me", "--format", "json").data;
  const recorded = sample("fields.json") as { fields: { name: string }[] };
  sameShape(fields, recorded);
  assert.deepEqual(
    fields.fields.map((f: { name: string }) => f.name),
    recorded.fields.map((f) => f.name),
  );
  const status = fields.fields.find((f: { name: string }) => f.name === "Status");
  assert.deepEqual(
    status.options.map((o: { name: string }) => o.name),
    ["Todo", "In Progress", "Done"],
  );
});

test("field-create matches the samples and refuses duplicates and ITERATION", () => {
  const state = world();
  create(state);
  const base = ["project", "field-create", "1", "--owner", "@me", "--format", "json"];
  const select = gh(
    state,
    ...base,
    "--name",
    "Priority",
    "--data-type",
    "SINGLE_SELECT",
    "--single-select-options",
    "P0,P1,P2,P3",
  );
  sameShape(select.data, sample("fc_SS.json"));
  assert.deepEqual(
    select.data.options.map((o: { name: string }) => o.name),
    ["P0", "P1", "P2", "P3"],
  );
  sameShape(
    gh(state, ...base, "--name", "Notes", "--data-type", "TEXT").data,
    sample("fc_TEXT.json"),
  );
  const dup = gh(state, ...base, "--name", "priority", "--data-type", "TEXT");
  assert.equal(dup.stderr.trim(), sampleText("err-field-duplicate.txt"));
  const iteration = gh(state, ...base, "--name", "Sprint", "--data-type", "ITERATION");
  assert.equal(iteration.stderr.trim(), sampleText("err-field-iteration.txt"));
});

test("link records the repository and a repeat link is a silent no-op", () => {
  const state = world();
  create(state);
  const link = ["project", "link", "1", "--owner", "octocat", "--repo", "octocat/demo"];
  assert.deepEqual(gh(state, ...link).stdout, "");
  assert.equal(gh(state, ...link).code, 0);
  assert.deepEqual(state.projects.octocat?.[0]?.linkedRepos, ["octocat/demo"]);
  const view = gh(state, "repo", "view", "octocat/demo", "--json", "projectsV2");
  assert.deepEqual(view.data.projectsV2.Nodes, [
    { number: 1, title: "Board", closed: false, owner: { login: "octocat" } },
  ]);
});

test("item-add is idempotent, matches the sample, and rejects unknown URLs", () => {
  const state = world();
  create(state);
  const add = (url: string) =>
    gh(state, "project", "item-add", "1", "--owner", "@me", "--url", url, "--format", "json");
  const first = add("https://github.com/octocat/demo/issues/6");
  sameShape(first.data, sample("add.json"));
  assert.equal(first.data.type, "Issue");
  assert.equal(add("https://github.com/octocat/demo/issues/6").data.id, first.data.id);
  assert.equal(add("https://github.com/octocat/demo/pull/7").data.type, "PullRequest");
  assert.equal(state.projects.octocat?.[0]?.items.length, 2);
  assert.equal(
    add("https://github.com/octocat/demo/issues/404").stderr.trim(),
    sampleText("err-item-not-found.txt"),
  );
});

test("item-edit sets single-select values that item-list reports", () => {
  const state = world();
  const project = create(state).data;
  const item = gh(
    state,
    "project",
    "item-add",
    "1",
    "--owner",
    "@me",
    "--url",
    "https://github.com/octocat/demo/issues/6",
    "--format",
    "json",
  ).data;
  const fields = gh(state, "project", "field-list", "1", "--owner", "@me", "--format", "json").data
    .fields;
  const status = fields.find((f: { name: string }) => f.name === "Status");
  const done = status.options.find((o: { name: string }) => o.name === "Done");
  const edit = (option: string) =>
    gh(
      state,
      "project",
      "item-edit",
      "--id",
      item.id,
      "--project-id",
      project.id,
      "--field-id",
      status.id,
      "--single-select-option-id",
      option,
      "--format",
      "json",
    );
  sameShape(edit(done.id).data, sample("edit_status.json"));
  assert.equal(edit("nope").stderr.trim(), sampleText("err-item-bad-option.txt"));
  const list = gh(state, "project", "item-list", "1", "--owner", "@me", "--format", "json").data;
  assert.equal(list.totalCount, 1);
  const recorded = (sample("items.json") as { items: Record<string, unknown>[] }).items[0] ?? {};
  const entry = list.items[0];
  assert.equal(entry.status, "Done");
  assert.deepEqual(entry.labels, ["type: docs"]);
  assert.deepEqual(entry.assignees, ["octocat"]);
  sameShape(entry.content, recorded.content);
  // The recorded item also had a milestone, which this issue lacks.
  const withoutMilestone = Object.fromEntries(
    Object.entries(recorded).filter(([key]) => key !== "milestone"),
  );
  sameShape(entry, withoutMilestone);
});

test("unsupported project commands fail loudly", () => {
  const state = world();
  create(state);
  assert.equal(gh(state, "project", "delete", "1", "--owner", "@me").code, 2);
  // item-edit by name is never used (#8).
  assert.equal(
    gh(
      state,
      "project",
      "item-edit",
      "1",
      "--owner",
      "@me",
      "--url",
      "u",
      "--field",
      "Status",
      "--value",
      "Done",
    ).code,
    2,
  );
});

test("every project call, mutations included, is recorded", () => {
  const state = world();
  create(state);
  gh(state, "project", "link", "1", "--owner", "@me", "--repo", "octocat/demo");
  assert.deepEqual(
    state.calls.map((args) => args[1]),
    ["create", "link"],
  );
});

test("scopes: none blocks reads, read:project allows only reads", () => {
  const state = world();
  create(state);
  state.scopes = ["repo"];
  const read = gh(state, "project", "view", "1", "--owner", "@me", "--format", "json");
  assert.equal(read.code, 1);
  assert.equal(read.stderr.trim(), sampleText("err-missing-scope.txt"));
  state.scopes = ["repo", "read:project"];
  assert.equal(gh(state, "project", "view", "1", "--owner", "@me", "--format", "json").code, 0);
  const write = create(state, "Second");
  assert.match(write.stderr, /missing required scopes \[project\]/);
  assert.equal(state.projects.octocat?.length, 1);
  state.scopes = null;
  assert.equal(create(state, "Second").code, 0);
});

test("an injected failure can hit the third item-edit only", () => {
  const state = world();
  const project = create(state).data;
  const item = gh(
    state,
    "project",
    "item-add",
    "1",
    "--owner",
    "@me",
    "--url",
    "https://github.com/octocat/demo/issues/6",
    "--format",
    "json",
  ).data;
  const status = state.projects.octocat?.[0]?.fields.find((f) => f.name === "Status");
  assert.ok(status);
  const stderr =
    "GraphQL: Something went wrong while executing your query. (updateProjectV2ItemFieldValue)";
  state.failures.push({ match: "project item-edit", stderr, times: 1, skip: 2 });
  const codes = status.options
    .concat(status.options)
    .slice(0, 4)
    .map(
      (option) =>
        gh(
          state,
          "project",
          "item-edit",
          "--id",
          item.id,
          "--project-id",
          project.id,
          "--field-id",
          status.id,
          "--single-select-option-id",
          option.id,
        ).code,
    );
  assert.deepEqual(codes, [0, 0, 1, 0]);
});
