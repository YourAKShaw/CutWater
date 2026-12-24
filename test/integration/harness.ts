// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { handle, newRepo, newState, type FakeState } from "../fake-gh/fake-github.mjs";
import type { Manifest } from "../../src/lib/manifest.ts";
import { tempDir, writeFiles } from "../helpers.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
export const BUNDLE = join(repoRoot, "skills/cutwater/scripts/cutwater.mjs");
const FAKE_BIN = join(repoRoot, "test/fake-gh/bin");

export interface Fixture {
  description: string;
  remote: string | null;
  github: { repo?: Record<string, unknown>; orgDotGithub?: Record<string, string[]> };
  files: Record<string, string>;
  generate?: boolean;
  /** GitHub Projects state; see sandbox/README.md. */
  project?: {
    state: "none" | "unrecorded" | "recorded" | "deleted";
    /** Status columns of a board made by hand. */
    status?: string[];
    issues?: { title: string; labels: string[]; status: string; priority: string }[];
  };
  expected: {
    classification: string;
    items: Record<string, string>;
    orgDefaultsPending?: string[];
    planConflicts?: string[];
    secondRunNoChanges?: boolean;
    /** Project actions planned when the user turns Projects on. */
    projectPlan?: string[];
    /** Issues on the board that disagree with their labels. */
    driftCount?: number;
  };
}

export function loadFixture(name: string): Fixture {
  return JSON.parse(
    readFileSync(join(repoRoot, "sandbox/fixtures", `${name}.json`), "utf8"),
  ) as Fixture;
}

export interface World {
  root: string;
  statePath: string;
  logPath: string;
  ghLogPath: string;
  state(): FakeState;
  setState(mutate: (state: FakeState) => void): void;
  cli(
    args: string[],
    input?: string,
  ): { code: number; stdout: string; stderr: string; json: () => unknown };
  ghCalls(): string[][];
}

export function world(
  opts: { remote?: string | null; files?: Record<string, string>; github?: Fixture["github"] } = {},
): World {
  const root = tempDir("cutwater-it-");
  const meta = tempDir("cutwater-it-meta-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  if (opts.files) writeFiles(root, opts.files);
  const state = newState();
  const remote = opts.remote === undefined ? "octocat/demo" : opts.remote;
  if (remote !== null) {
    execFileSync("git", ["remote", "add", "origin", `https://github.com/${remote}.git`], {
      cwd: root,
    });
    state.repos[remote] = newRepo(opts.github?.repo ?? {});
  }
  state.orgDotGithub = opts.github?.orgDotGithub ?? {};
  const statePath = join(meta, "state.json");
  const logPath = join(meta, "cutwater.log");
  const ghLogPath = join(meta, "gh.log");
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(logPath, "");
  writeFileSync(ghLogPath, "");
  const read = () => JSON.parse(readFileSync(statePath, "utf8")) as FakeState;
  return {
    root,
    statePath,
    logPath,
    ghLogPath,
    state: read,
    setState(mutate) {
      const next = read();
      mutate(next);
      writeFileSync(statePath, JSON.stringify(next));
    },
    cli(args, input) {
      const result = spawnSync(process.execPath, [BUNDLE, ...args], {
        cwd: root,
        input,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${FAKE_BIN}${delimiter}${process.env.PATH ?? ""}`,
          FAKE_GH_STATE: statePath,
          FAKE_GH_LOG: ghLogPath,
          CUTWATER_LOG: logPath,
          // Never read the developer's own cutwater config in tests.
          XDG_CONFIG_HOME: meta,
          CUTWATER_RETRY_BASE_MS: "0",
          CUTWATER_NOW: "2026-11-10T12:00:00Z",
        },
      });
      return {
        code: result.status ?? 1,
        stdout: result.stdout,
        stderr: result.stderr,
        json: () => JSON.parse(result.stdout) as unknown,
      };
    },
    ghCalls() {
      return readFileSync(ghLogPath, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as string[]);
    },
  };
}

/** Defaults → answers.json → plan.json in the world's metadata directory. */
export function prepare(
  w: World,
  edit: (answers: Record<string, unknown>) => void = () => {},
): { answers: string; plan: string } {
  const answers = join(w.statePath, "..", "answers.json");
  const plan = join(w.statePath, "..", "plan.json");
  const defaults = w.cli(["defaults", "--out", answers, "--json"]);
  if (defaults.code !== 0) throw new Error(`defaults failed: ${defaults.stdout}${defaults.stderr}`);
  const parsed = JSON.parse(readFileSync(answers, "utf8")) as Record<string, unknown>;
  parsed.description = "A demo project";
  edit(parsed);
  writeFileSync(answers, JSON.stringify(parsed));
  const planned = w.cli(["plan", "--answers", answers, "--out", plan, "--json"]);
  if (planned.code !== 0) throw new Error(`plan failed: ${planned.stdout}${planned.stderr}`);
  return { answers, plan };
}

export const BOARD = "Demo board";
export const PROJECT_GATES =
  "project-create,project-adopt,project-link,project-field-options:status";

/** Turn Projects on in the answers, as the interview would. */
export const chooseProject = (answers: Record<string, unknown>, extra: object = {}) =>
  void (answers.project = {
    ...{ enabled: true, mode: "create", title: BOARD, owner: "octocat", seed: false },
    ...{ fields: ["status", "priority"], ...extra },
  });

/** The world of a `project-*` fixture: its files, its board and the issues on it. */
export function projectWorld(fixture: Fixture): World {
  const w = world({ remote: fixture.remote, files: fixture.files, github: fixture.github });
  w.setState((state) => void (state.scopes = ["repo", "workflow", "project"]));
  const { project } = fixture;
  if (project === undefined || project.state === "none") return w;
  const owner = ["--owner", "octocat"];
  if (project.state === "unrecorded") {
    w.setState((state) => {
      handle(state, ["project", "create", ...owner, "--title", BOARD]);
      handle(state, ["project", "link", "1", ...owner, "--repo", "octocat/demo"]);
      const status = state.projects.octocat?.[0]?.fields.find((field) => field.name === "Status");
      if (status) status.options = (project.status ?? []).map((name) => ({ id: name, name }));
    });
    return w;
  }
  const files = prepare(w, chooseProject);
  const done = (args: string[]) => {
    const result = w.cli(args);
    if (result.code !== 0) throw new Error(`${args[0]} failed: ${result.stdout}${result.stderr}`);
  };
  done(["apply", "--plan", files.plan, "--yes", "none"]);
  done(["project", "ensure", "--plan", files.plan, "--yes", PROJECT_GATES]);
  const manifest = JSON.parse(
    readFileSync(join(w.root, ".github/cutwater.json"), "utf8"),
  ) as Manifest;
  w.setState((state) => {
    const board = state.projects.octocat?.[0];
    const fields = manifest.project?.fields;
    if (!board || !fields?.status || !fields.priority) throw new Error("the board is incomplete");
    for (const [index, issue] of (project.issues ?? []).entries()) {
      const number = index + 1;
      state.repos["octocat/demo"]?.issues.push({
        ...{ number, title: issue.title, state: "OPEN" },
        url: `https://github.com/octocat/demo/issues/${number}`,
        labels: issue.labels.map((name) => ({ name })),
      });
      board.items.push({
        id: `PVTI_${number}`,
        contentUrl: `https://github.com/octocat/demo/issues/${number}`,
        fieldValues: {
          [fields.status.id]: (fields.status.options as Record<string, string>)[issue.status] ?? "",
          [fields.priority.id]:
            (fields.priority.options as Record<string, string>)[issue.priority] ?? "",
        },
      });
    }
    if (project.state === "deleted") state.projects.octocat = [];
  });
  return w;
}

export const MUTATING = (args: string[]) =>
  (args[0] === "label" && args[1] === "create") ||
  (args[0] === "repo" && args[1] === "create") ||
  (args[0] === "project" && !["list", "view", "field-list", "item-list"].includes(args[1] ?? "")) ||
  args.includes("#CutwaterFieldOptions") ||
  (args[0] === "api" &&
    args.some((arg, i) => (arg === "--method" || arg === "-X") && args[i + 1] !== "GET"));
