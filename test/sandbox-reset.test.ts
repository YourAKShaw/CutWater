// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { newState, type FakeState } from "./fake-gh/fake-github.mjs";
import { tempDir } from "./helpers.ts";

const RESET = fileURLToPath(new URL("../sandbox/reset.mjs", import.meta.url));
const FAKE = fileURLToPath(new URL("./fake-gh/bin/gh", import.meta.url));

/** The fake gh plus the two deletions that only this maintainer tool may ask for. */
const GH = `#!/usr/bin/env node
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const [a, b, target] = process.argv.slice(2);
const path = process.env.FAKE_GH_STATE;
const change = (edit) => {
  const state = JSON.parse(fs.readFileSync(path, "utf8"));
  edit(state);
  fs.writeFileSync(path, JSON.stringify(state));
};
if (a === "repo" && b === "delete") {
  change((state) => { (state.deleted ??= []).push(target); delete state.repos[target]; });
  fs.rmSync(process.env.REMOTES + "/" + target + ".git", { recursive: true, force: true });
} else if (a === "project" && b === "delete") {
  change((state) => {
    const kept = state.projects["sandbox-org"].filter((p) => p.number !== Number(target));
    (state.deleted ??= []).push("board " + target);
    state.projects["sandbox-org"] = kept;
  });
} else {
  if (a === "repo" && b === "create")
    execFileSync("git", ["init", "-q", "--bare", process.env.REMOTES + "/" + target + ".git"]);
  const input = a === "api" ? fs.readFileSync(0) : undefined;
  const done = spawnSync(${JSON.stringify(FAKE)}, process.argv.slice(2), { input });
  const user = a === "api" && b === "user" && process.argv.includes("--jq");
  process.stdout.write(user ? JSON.parse(done.stdout).login : done.stdout);
  process.stderr.write(done.stderr);
  process.exitCode = done.status;
}
`;

function setup() {
  const dir = tempDir("cutwater-reset-");
  const [bin, state, remotes] = [join(dir, "gh"), join(dir, "state.json"), join(dir, "remotes")];
  writeFileSync(bin, GH);
  chmodSync(bin, 0o755);
  const first: FakeState = newState();
  first.scopes = ["repo", "workflow", "project"];
  first.orgs = ["sandbox-org"];
  writeFileSync(state, JSON.stringify(first));
  const config = [`url.${remotes}/.pushInsteadOf`, "https://github.com/"];
  const identity = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com" };
  const run = (args: string[], env: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, [RESET, ...args], {
      cwd: dir,
      encoding: "utf8",
      input: "",
      env: {
        ...process.env,
        ...identity,
        ...{ GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" },
        ...{ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: config[0], GIT_CONFIG_VALUE_0: config[1] },
        ...{ PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`, REMOTES: remotes },
        ...{ FAKE_GH_STATE: state, XDG_CONFIG_HOME: dir, CUTWATER_RETRY_BASE_MS: "0" },
        ...{ CUTWATER_SANDBOX_OWNER: "sandbox-org", ...env },
      },
    });
    return { code: result.status, text: result.stdout + result.stderr };
  };
  const read = () => JSON.parse(readFileSync(state, "utf8")) as FakeState & { deleted?: string[] };
  return { run, read };
}

test("reset refuses without an owner, --confirm, or on the user's own account (security)", () => {
  const { run, read } = setup();
  assert.equal(run(["--confirm"], { CUTWATER_SANDBOX_OWNER: "" }).code, 1);
  assert.match(run(["--projects"]).text, /Projects titled cutwater-sbx-\*.*--confirm/);
  assert.match(run(["--confirm"], { CUTWATER_SANDBOX_OWNER: "octocat" }).text, /Refusing/);
  assert.match(run(["--confirm", "project-drift"]).text, /skipped.*--projects/);
  assert.equal(read().deleted, undefined);
});

test("reset rebuilds the drift fixture, and deletes only its own board", () => {
  const { run, read } = setup();
  const first = run(["--confirm", "--projects", "project-adopt"]);
  assert.equal(first.code, 0, first.text);
  const again = run(["--confirm", "--projects", "project-adopt", "project-drift"]);
  assert.equal(again.code, 0, again.text);
  const state = read();
  const boards = state.projects["sandbox-org"] ?? [];
  assert.deepEqual(
    boards.map((board) => [board.title, board.items.length]),
    [
      ["cutwater-sbx-project-adopt", 0],
      ["cutwater-sbx-project-drift", 3],
    ],
  );
  assert.deepEqual(
    state.deleted?.filter((entry) => entry.startsWith("board")),
    ["board 1"],
  );
});
