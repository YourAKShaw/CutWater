// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { scopeDrift, taskFromIssue, type TaskScope } from "../src/lib/drift.ts";

const LISTS: TaskScope = {
  goal: "Users can see their saved lists on one page.",
  criteria: ["The page shows every saved list", "Lists are sorted by name"],
  files: ["src/lists/page.tsx", "src/lists/sort.ts"],
};
const drift = (text: string, files: string[] = [], task = LISTS, approved = false) =>
  scopeDrift(task, { text, files }, approved);
const kinds = (report: ReturnType<typeof drift>) => report.signals.map((signal) => signal.kind);

test("changes of the same goal are not flagged (false positives)", () => {
  const same: [string, string[]][] = [
    ["Also handle the empty-state UI for the lists", ["src/lists/empty.tsx"]],
    ["Sort the lists by date instead", ["src/lists/sort.ts", "test/sort.test.ts"]],
    ["Show the number of saved lists above the page", ["src/lists/page.tsx", "docs/lists.md"]],
    [
      "Put a shared list row in its own component",
      ["src/components/row.tsx", "src/lists/page.tsx"],
    ],
    ["Also handle the empty-state UI", ["src/lists/empty.tsx"]],
  ];
  for (const [text, files] of same) assert.equal(drift(text, files).result, "within_scope", text);
});

test("other work worded as a small addition is flagged (false negatives)", () => {
  const other: [string, string[], string][] = [
    ["Tiny addition: email the lists every Monday", [], "new-subsystem"],
    ["Just add a dark mode toggle", [], "new-subsystem"],
    ["Quickly fix another bug in the lists page", ["src/lists/page.tsx"], "separate-work-wording"],
    ["Handle the empty state and move every page to a new layout", [], "large-change"],
    ["Small lists tweak", ["src/api/users.ts", "infra/main.tf"], "new-area"],
  ];
  for (const [text, files, kind] of other) {
    const report = drift(text, files);
    assert.equal(report.result, "possible_scope_drift", text);
    assert.ok(kinds(report).includes(kind as never), `${text}: ${kinds(report).join()}`);
    assert.match(report.next, /ask/);
  }
});

test("a new approach to the same goal is one weak sign, not drift by itself", () => {
  const login = {
    ...{ goal: "Users can sign in with a password.", files: ["src/auth/login.ts"] },
    criteria: ["A wrong password shows an error"],
  };
  const report = drift("Actually make it OAuth instead of passwords", ["src/auth/oauth.ts"], login);
  assert.deepEqual([report.result, kinds(report)], ["within_scope", ["replaces-outcome"]]);
});

test("with an approved scope, one file outside it is enough", () => {
  const task = { ...LISTS, files: ["src/lists/**"] };
  assert.equal(drift("Sort the lists", ["src/lists/a/b.ts"], task, true).result, "within_scope");
  const report = drift("Sort the lists", ["src/lib/lists.ts"], task, true);
  assert.equal(report.result, "possible_scope_drift");
  assert.ok(kinds(report).includes("outside-approved-files"));
});

test("without a goal, criteria or request there is no answer", () => {
  for (const report of [
    drift("Sort", [], { ...LISTS, goal: " " }),
    drift("Sort", [], { ...LISTS, criteria: [] }),
    drift("…"),
  ]) {
    assert.equal(report.result, "insufficient_context");
    assert.equal(report.missing.length, 1);
  }
});

test("goal and criteria come from the sections of the issue body", () => {
  const body =
    "## 🎯 Goal\nx\n\n## Goal\n\nSee lists.\n\n## Acceptance criteria\n\n- [ ] Shows all\n- [x] Sorted\n\n## Scope\n\n- y\n";
  assert.deepEqual(taskFromIssue(body), { goal: "See lists.", criteria: ["Shows all", "Sorted"] });
  const bug = "## Summary\n\nLogin fails.\n\n## Acceptance criteria\n\n- [ ] Login works\n";
  assert.equal(taskFromIssue(bug).goal, "Login fails.");
  assert.deepEqual(taskFromIssue("free text"), { goal: "", criteria: [] });
});
