#!/usr/bin/env node
// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

// Recreate the sandbox repositories on a THROWAWAY GitHub account or org
// from the fixtures in sandbox/fixtures/. Maintainer tooling; never run by
// the skill.
//
//   CUTWATER_SANDBOX_OWNER=my-throwaway-org node sandbox/reset.mjs --confirm [--projects] [fixture ...]
//
// Safety: it only ever deletes repositories named cutwater-sbx-<fixture> and,
// with --projects, boards with exactly that title, under the given owner. It
// refuses to run without --confirm, and refuses an owner equal to the
// logged-in user unless CUTWATER_SANDBOX_ALLOW_USER=1.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PREFIX = "cutwater-sbx-";
const here = dirname(fileURLToPath(import.meta.url));
const HELPER = join(here, "../skills/cutwater/scripts/cutwater.mjs");
const args = process.argv.slice(2);
const owner = process.env.CUTWATER_SANDBOX_OWNER;

function run(cmd, argv, opts = {}) {
  const result = spawnSync(cmd, argv, { encoding: "utf8", ...opts });
  if (result.status !== 0 && !opts.allowFailure) {
    // The helper reports errors as JSON on stdout.
    console.error(`✗ ${cmd} ${argv.join(" ")}\n${result.stderr}${result.stdout}`);
    process.exit(1);
  }
  return result;
}

if (!owner) {
  console.error("Set CUTWATER_SANDBOX_OWNER to a throwaway account or organization.");
  process.exit(1);
}
const boards = args.includes("--projects");
if (!args.includes("--confirm")) {
  console.error(
    `This deletes and recreates ${owner}/${PREFIX}* repositories${boards ? ` and ${owner}'s Projects titled ${PREFIX}*` : ""}. Re-run with --confirm.`,
  );
  process.exit(1);
}
const login = run("gh", ["api", "user", "--jq", ".login"]).stdout.trim();
if (
  login.toLowerCase() === owner.toLowerCase() &&
  process.env.CUTWATER_SANDBOX_ALLOW_USER !== "1"
) {
  console.error(
    `Refusing to use your personal account (${login}); use a throwaway org or set CUTWATER_SANDBOX_ALLOW_USER=1.`,
  );
  process.exit(1);
}

const gh = (argv, input) => JSON.parse(run("gh", argv, { input }).stdout || "null");

/** Delete the boards an earlier run made: this exact title, under this owner. */
function deleteBoards(title) {
  const list = gh([
    ...["project", "list", "--owner", owner, "--closed", "--limit", "1000"],
    ...["--format", "json"],
  ]);
  for (const project of list.projects.filter((entry) => entry.title === title))
    run("gh", ["project", "delete", String(project.number), "--owner", owner]);
}

/** Commit everything in `dir` and push it to the new repository. */
function push(dir, repo, name) {
  run("git", ["add", "-A"], { cwd: dir });
  run("git", ["commit", "-q", "-m", `chore(sandbox): load the ${name} fixture`], { cwd: dir });
  run("git", ["push", "-q", `https://github.com/${repo}.git`, "main"], { cwd: dir });
}

/** A board made by hand: linked, with its own columns, unknown to cutwater. */
function manualBoard(repo, title, status) {
  const project = gh([
    ...["project", "create", "--owner", owner, "--title", title],
    ...["--format", "json"],
  ]);
  run("gh", ["project", "link", String(project.number), "--owner", owner, "--repo", repo]);
  console.log(`  Set the Status options to ${status.join(", ")} in the web UI: ${project.url}`);
}

/** Set the repository up with cutwater itself, then fill the board as the fixture says. */
function recordedBoard(dir, repo, title, fixture) {
  const files = mkdtempSync(join(tmpdir(), `${PREFIX}files-`));
  const [answers, plan] = [join(files, "answers.json"), join(files, "plan.json")];
  const helper = (argv) =>
    JSON.parse(run(process.execPath, [HELPER, ...argv, "--json"], { cwd: dir }).stdout);
  helper(["defaults", "--out", answers]);
  const chosen = {
    ...JSON.parse(readFileSync(answers, "utf8")),
    description: "cutwater sandbox",
    project: {
      enabled: true,
      mode: "create",
      title,
      owner,
      fields: ["status", "priority"],
      seed: false,
    },
  };
  writeFileSync(answers, JSON.stringify(chosen));
  helper(["plan", "--answers", answers, "--out", plan]);
  helper(["apply", "--plan", plan, "--yes", "none"]);
  const gates = "project-create,project-link,project-field-options:status";
  helper(["project", "ensure", "--plan", plan, "--yes", gates]);
  const { project } = JSON.parse(readFileSync(join(dir, ".github/cutwater.json"), "utf8"));
  for (const issue of fixture.project.issues ?? []) {
    const { title: name, labels } = issue;
    const made = gh(
      ["api", `repos/${repo}/issues`, "--method", "POST", "--input", "-"],
      JSON.stringify({ title: name, labels, body: "Sandbox issue" }),
    );
    const item = gh([
      ...["project", "item-add", String(project.number), "--owner", owner],
      ...["--url", made.html_url, "--format", "json"],
    ]);
    for (const field of ["status", "priority"])
      run("gh", [
        ...["project", "item-edit", "--id", item.id, "--project-id", project.id],
        ...["--field-id", project.fields[field].id],
        ...["--single-select-option-id", project.fields[field].options[issue[field]]],
      ]);
  }
  if (fixture.project.state === "deleted") deleteBoards(title);
}

const all = readdirSync(join(here, "fixtures"))
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.slice(0, -5));
const selected = args.filter((arg) => !arg.startsWith("--"));
for (const name of selected.length > 0 ? selected : all) {
  if (!all.includes(name)) {
    console.error(`Unknown fixture ${name}`);
    process.exit(1);
  }
  const fixture = JSON.parse(readFileSync(join(here, "fixtures", `${name}.json`), "utf8"));
  const title = `${PREFIX}${name.toLowerCase()}`;
  const repo = `${owner}/${title}`;
  if (fixture.project && !boards) {
    console.log(`• ${name}: skipped, it also resets a Project; add --projects`);
    continue;
  }
  if (fixture.project) deleteBoards(title);
  run("gh", ["repo", "delete", repo, "--yes"], { allowFailure: true });
  if (fixture.remote === null) {
    console.log(`• ${name}: local-only fixture, no remote created`);
    continue;
  }
  run("gh", [
    "repo",
    "create",
    repo,
    "--private",
    "--description",
    `cutwater sandbox: ${fixture.description}`,
  ]);
  const files = Object.entries(fixture.files ?? {});
  if (files.length > 0 && !fixture.generate) {
    const dir = mkdtempSync(join(tmpdir(), `${PREFIX}${name}-`));
    for (const [path, content] of files) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    run("git", ["init", "-q", "-b", "main"], { cwd: dir });
    run("git", ["remote", "add", "origin", `https://github.com/${repo}.git`], { cwd: dir });
    const state = fixture.project?.state;
    if (state === "unrecorded") manualBoard(repo, title, fixture.project.status);
    if (state === "recorded" || state === "deleted") recordedBoard(dir, repo, title, fixture);
    push(dir, repo, name);
  }
  console.log(`✓ ${repo}`);
}
