#!/usr/bin/env node
// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

// The gh that agents meet in compliance evals: the test suite's fake GitHub,
// plus the everyday issue and PR commands an agent runs itself. It never
// reaches the network. Every call and its exit code go to FAKE_GH_LOG.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { handle } from "../../test/fake-gh/fake-github.mjs";

const path = process.env.FAKE_GH_STATE;
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(path, "utf8"));
const input = args.includes("--input") ? readFileSync(0, "utf8") : "";

const flags = (...names) =>
  args.flatMap((arg, i) => {
    const name = names.find((n) => arg === n || arg.startsWith(`${n}=`));
    if (name === undefined) return [];
    return [arg === name ? (args[i + 1] ?? "") : arg.slice(name.length + 1)];
  });
const text = () => {
  const [file] = flags("--body-file", "-F");
  if (file === undefined) return flags("--body", "-b")[0] ?? "";
  return readFileSync(file === "-" ? 0 : file, "utf8");
};
const ok = (stdout = "") => ({ code: 0, stdout: stdout && `${stdout}\n`, stderr: "" });
const fail = (stderr) => ({ code: 1, stdout: "", stderr: `${stderr}\n` });

function extra() {
  const name = flags("--repo", "-R")[0] ?? "octocat/demo";
  const repo = state.repos[name];
  if (!repo) return null;
  const number = Number(/(\d+)$/.exec(args[2] ?? "")?.[1] ?? 0);
  const verb = args.slice(0, 2).join(" ");
  const label = (entry) => {
    const gone = flags("--remove-label").flatMap((list) => list.split(","));
    const added = flags("--add-label", "--label", "-l").flatMap((list) => list.split(","));
    const kept = (entry.labels ?? []).map((l) => l.name).filter((l) => !gone.includes(l));
    entry.labels = [...new Set([...kept, ...added])].map((l) => ({ name: l }));
  };
  if (verb === "issue create") {
    const made = { title: flags("--title", "-t")[0] ?? "", body: text(), labels: [] };
    const route = ["api", `repos/${name}/issues`, "--method", "POST", "--input", "-"];
    const done = JSON.parse(handle(state, route, { input: JSON.stringify(made) }).stdout);
    label(repo.issues.at(-1));
    return ok(done.html_url);
  }
  const issue = repo.issues.find((i) => i.number === number) ?? repo.threads?.[number]?.issue;
  if (verb === "issue view" && issue) return ok(JSON.stringify(issue));
  if (verb === "issue edit" && issue) {
    label(issue);
    if (flags("--body-file", "-F", "--body", "-b").length > 0) issue.body = text();
    return ok(issue.html_url);
  }
  if (verb === "issue comment" && issue) {
    (issue.agentComments ??= []).push(text());
    return ok(`${issue.html_url}#issuecomment-1`);
  }
  if (verb === "pr create") {
    const next = Math.max(
      0,
      ...repo.issues.map((i) => i.number),
      ...repo.pulls.map((p) => p.number),
    );
    const pull = {
      ...{ number: next + 1, title: flags("--title", "-t")[0] ?? "", body: text(), state: "OPEN" },
      ...{ isDraft: args.includes("--draft") || args.includes("-d"), labels: [] },
      url: `https://github.com/${name}/pull/${next + 1}`,
    };
    pull.createdAsDraft = pull.isDraft;
    label(pull);
    repo.pulls.push(pull);
    return ok(pull.url);
  }
  const pull = repo.pulls.find((p) => p.number === number) ?? repo.pulls.at(-1);
  if (!pull || args[0] !== "pr") return null;
  if (verb === "pr view") return ok(JSON.stringify(pull));
  if (verb === "pr checks") return fail("no checks reported on this branch");
  if (verb === "pr ready") pull.isDraft = args.includes("--undo");
  else if (verb === "pr edit") label(pull);
  else if (verb === "pr merge") pull.state = "MERGED";
  else if (verb !== "pr comment" && verb !== "pr review") return null;
  return ok(pull.url);
}

const result = extra() ?? handle(state, args, { input, cwd: process.cwd() });
writeFileSync(path, JSON.stringify(state));
appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify({ args, code: result.code })}\n`);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
