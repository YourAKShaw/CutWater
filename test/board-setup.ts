// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import type { Manifest, ManifestProject } from "../src/lib/manifest.ts";
import { syncProject, type SyncOptions } from "../src/lib/sync.ts";
import { handle } from "./fake-gh/fake-github.mjs";
import { sandbox } from "./helpers.ts";
import { MUTATING } from "./integration/harness.ts";

const REPO = "octocat/demo";

/** A board as `project ensure` leaves it, with issue #1 and PR #2 that closes it. */
export function boardSetup(items?: "issues+prs") {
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
  return { manifest, box, repo, issue, pull, project, status, priority, sync, writes, card, label };
}
