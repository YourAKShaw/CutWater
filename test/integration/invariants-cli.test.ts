// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { writeFiles } from "../helpers.ts";
import { world } from "./harness.ts";

test("cw invariants: off by default, picks by changed files, logs, and reports doubt", () => {
  const w = world({ files: { "src/main.ts": "await migrate(); // must finish before listen()" } });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: w.root,
    });
  const run = (...args: string[]) => w.cli(["invariants", ...args]);
  assert.match(run("for-task").stdout, /No invariants/);
  const example = new URL("../../evals/invariants/example.json", import.meta.url);
  const file = JSON.parse(readFileSync(example, "utf8")) as { invariants: { id: string }[] };
  file.invariants = file.invariants.filter((entry) => entry.id.startsWith("startup."));
  writeFiles(w.root, { ".github/cutwater-invariants.json": JSON.stringify(file) });
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.equal(run("check").code, 0);
  assert.match(run("for-task", "--issue", "3").stdout, /0 of 1.*\n.*Left out: startup/);
  writeFiles(w.root, { "src/db/new.ts": "" });
  const picked = run("for-task", "--issue", "3");
  assert.match(picked.stdout, /1 of 1/, picked.stderr);
  assert.match(picked.stdout, /Picked because src\/db\/new\.ts is in startup/);
  const log = run("log", "--issue", "3").stdout.trim().split("\n");
  assert.equal(log.length, 2);
  assert.match(log[1] ?? "", /startup\.migrate-before-listen/);
  assert.match(
    git("status", "--porcelain").toString(),
    /^\?\? src\/db\/\n$/,
    "the log is not in the tree",
  );
  writeFileSync(join(w.root, "src/main.ts"), "listen();");
  assert.equal(run("check").code, 4);
  assert.match(run("for-task").stdout, /Do not rely on these/);
});
