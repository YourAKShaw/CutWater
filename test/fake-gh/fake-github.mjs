// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

// An in-memory stand-in for the parts of GitHub that cutwater talks to
// through gh. Used directly by unit tests and through test/fake-gh/bin/gh
// by integration tests. Unsupported commands fail loudly (exit 2).
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { URLSearchParams } from "node:url";
import { handleGraphql, handleProject } from "./projects.mjs";

export function newState(overrides = {}) {
  return {
    login: "octocat",
    authenticated: true,
    scopes: ["gist", "read:org", "repo", "workflow"],
    repos: {},
    projects: {},
    orgDotGithub: {},
    failures: [],
    nextId: 100,
    calls: [],
    ...overrides,
  };
}

export function newRepo(overrides = {}) {
  return {
    visibility: "PRIVATE",
    defaultBranch: "main",
    hasWikiEnabled: true,
    wikiInitialized: false,
    isEmpty: false,
    labels: [],
    rulesets: [],
    reactions: [],
    issues: [],
    pulls: [],
    threads: {},
    runLogs: {},
    ...overrides,
  };
}

/** Numeric ids of the accounts in the merge-guard tests. */
const accountId = (state, login) => state.users?.[login]?.id ?? 1;
const isAdmin = (state) => state.admin !== false;

function bypassMode(state, ruleset, login) {
  const actor = (ruleset.bypass_actors ?? []).find(
    (a) => a.actor_type === "User" && a.actor_id === accountId(state, login),
  );
  return actor === undefined ? "never" : (actor.bypass_mode ?? "always");
}

/** What GitHub shows the current account: bypass_actors only to those who can edit. */
function viewRuleset(state, ruleset) {
  const { bypass_actors, ...rest } = ruleset;
  const mode = bypassMode(state, ruleset, state.login);
  return {
    ...rest,
    current_user_can_bypass: mode === "pull_request" ? "pull_requests_only" : mode,
    ...(isAdmin(state) ? { bypass_actors: bypass_actors ?? [] } : {}),
  };
}

/** GitHub's decision on an update of the default branch, by merge or by direct push. */
export function tryUpdateDefaultBranch(state, repoName, login, { viaPullRequest }) {
  for (const ruleset of state.repos[repoName].rulesets) {
    if (ruleset.enforcement !== "active") continue;
    const mode = bypassMode(state, ruleset, login);
    if (mode === "always" || (mode === "pull_request" && viaPullRequest)) continue;
    const types = ruleset.rules.map((rule) => rule.type);
    if (types.includes("update")) return { allowed: false, by: ruleset.name };
    if (types.includes("pull_request") && !viaPullRequest)
      return { allowed: false, by: ruleset.name };
  }
  return { allowed: true, by: null };
}

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const fail = (stderr, code = 1) => ({ code, stdout: "", stderr: `${stderr}\n` });
const json = (value) => ok(`${JSON.stringify(value)}\n`);

function flag(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? null : (args[index + 1] ?? null);
}

function notFoundRepo(name) {
  return fail(`GraphQL: Could not resolve to a Repository with the name '${name}'. (repository)`);
}

function apiArgs(args) {
  let method = null;
  let path = null;
  const fields = {};
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-X" || arg === "--method") method = args[++i].toUpperCase();
    else if (arg === "-f" || arg === "-F" || arg === "--field" || arg === "--raw-field") {
      const [key, ...rest] = args[++i].split("=");
      fields[key] = rest.join("=");
    } else if (arg === "--input") i++;
    else if (arg === "--jq" || arg === "-q" || arg === "-H") i++;
    else if (!arg.startsWith("-") && path === null) path = arg.replace(/^\//, "");
  }
  return { method: method ?? (Object.keys(fields).length > 0 ? "POST" : "GET"), path, fields };
}

/** Handle one gh invocation. Mutates state. */
export function handle(state, args, { input = "", cwd = process.cwd(), lossApplied = false } = {}) {
  if (!lossApplied) state.calls.push(args);
  const verb = `${args[0] ?? ""} ${args[1] ?? ""}`;
  const injected = lossApplied
    ? undefined
    : state.failures.find((f) => verb.startsWith(f.match) && f.times > 0);
  // `skip` lets matching calls through first, so a test can fail the third one.
  if (injected && (injected.skip ?? 0) > 0) injected.skip--;
  else if (injected) {
    injected.times--;
    return fail(injected.stderr);
  }
  // The request lands on GitHub, but the client sees a failure (#45).
  const lost = lossApplied
    ? undefined
    : (state.lostResponses ?? []).find((f) => args.join(" ").includes(f.match) && f.times > 0);
  if (lost) {
    lost.times--;
    handle(state, args, { input, cwd, lossApplied: true });
    return fail(lost.stderr ?? "HTTP 502: Bad Gateway");
  }
  if (args[0] === "--version") return ok("gh version 2.100.0 (2026-09-03)\n");
  if (verb === "auth status") {
    if (!state.authenticated)
      return fail("You are not logged into any GitHub hosts. To log in, run: gh auth login");
    const scopes =
      state.scopes === null
        ? ""
        : `\n  - Token scopes: ${state.scopes.map((s) => `'${s}'`).join(", ")}`;
    return ok(
      `github.com\n  ✓ Logged in to github.com account ${state.login} (keyring)\n  - Active account: true${scopes}\n`,
    );
  }
  if (!state.authenticated)
    return fail("To get started with GitHub CLI, please run:  gh auth login");

  if (verb === "pr merge") return fail("fake gh: cutwater must never merge", 99);

  if (verb === "repo view") {
    const name = args[2];
    const repo = state.repos[name];
    if (!repo) return notFoundRepo(name);
    if (flag(args, "--json") === "projectsV2") {
      if (state.scopes !== null && !state.scopes.some((s) => s.endsWith("project")))
        return fail(
          "error: your authentication token is missing required scopes [read:project]\nTo request it, run:  gh auth refresh -s read:project",
        );
      // Boards linked with `gh project link`, plus any a test seeded directly.
      const linked = Object.entries(state.projects ?? {}).flatMap(([owner, list]) =>
        list
          .filter((p) => p.linkedRepos.includes(name))
          .map((p) => ({
            number: p.number,
            title: p.title,
            closed: p.closed,
            owner: { login: owner },
          })),
      );
      return json({ projectsV2: { Nodes: [...(repo.linkedProjects ?? []), ...linked] } });
    }
    return json({
      nameWithOwner: name,
      defaultBranchRef: repo.isEmpty ? { name: "" } : { name: repo.defaultBranch },
      visibility: repo.visibility,
      hasWikiEnabled: repo.hasWikiEnabled,
      isEmpty: repo.isEmpty,
      isInOrganization: Boolean(repo.isInOrganization),
    });
  }
  if (args[0] === "project") return handleProject(state, args);
  if (verb === "repo create") {
    const name = args[2];
    if (state.repos[name])
      return fail("GraphQL: Name already exists on this account (createRepository)");
    const visibility = args.includes("--public")
      ? "PUBLIC"
      : args.includes("--internal")
        ? "INTERNAL"
        : "PRIVATE";
    state.repos[name] = newRepo({ visibility, isEmpty: true, defaultBranch: "" });
    if (args.includes("--remote=origin") || flag(args, "--remote") === "origin") {
      try {
        execFileSync("git", ["remote", "add", "origin", `https://github.com/${name}.git`], {
          cwd,
          stdio: "ignore",
        });
      } catch {
        // Not a git repository or remote already set; real gh would also fail later.
      }
    }
    return ok(`https://github.com/${name}\n`);
  }

  const repoName = flag(args, "--repo") ?? flag(args, "-R");
  if (verb === "label list") {
    const repo = state.repos[repoName];
    if (!repo) return notFoundRepo(repoName);
    return json(repo.labels);
  }
  if (verb === "label create") {
    const repo = state.repos[repoName];
    if (!repo) return notFoundRepo(repoName);
    const name = args[2];
    const color = (flag(args, "--color") ?? "ededed").toLowerCase();
    const description = flag(args, "--description") ?? "";
    const existing = repo.labels.find((l) => l.name.toLowerCase() === name.toLowerCase());
    if (existing && !args.includes("--force"))
      return fail(
        `label with name "${name}" already exists; use \`--force\` to update its color and description`,
      );
    if (existing) Object.assign(existing, { color, description });
    else repo.labels.push({ name, color, description });
    return ok();
  }
  if (verb === "issue list") return json(state.repos[repoName]?.issues ?? []);
  if (verb === "run view") {
    const log = state.repos[repoName]?.runLogs?.[args[2]];
    return log === undefined ? fail("HTTP 404: Not Found") : ok(log);
  }
  if (verb === "pr list") return json(state.repos[repoName]?.pulls ?? []);

  if (verb === "api graphql") return handleGraphql(state, input);
  if (args[0] === "api") {
    const { method, path, fields } = apiArgs(args);
    if (path === "user") {
      if (state.appToken) return fail("gh: Resource not accessible by integration (HTTP 403)");
      return json({ login: state.login });
    }
    const profile = /^users\/([^/]+)$/.exec(path ?? "");
    if (profile) {
      const user = state.users?.[profile[1]];
      return user ? json({ login: profile[1], ...user }) : fail("HTTP 404: Not Found");
    }
    const dotGithub = /^repos\/([^/]+)\/\.github(?:\/contents\/(.+))?$/.exec(path);
    if (dotGithub) {
      const files = state.orgDotGithub[dotGithub[1]];
      if (!files) return fail("HTTP 404: Not Found");
      if (!dotGithub[2]) return json({ name: ".github" });
      return files.some((f) => f === dotGithub[2] || f.startsWith(`${dotGithub[2]}/`))
        ? json({ path: dotGithub[2] })
        : fail("HTTP 404: Not Found");
    }
    const match = /^repos\/([^/]+\/[^/]+)\/(.+)$/.exec(path ?? "");
    if (!match) return fail(`fake gh: unsupported api path ${path}`, 2);
    const repo = state.repos[match[1]];
    if (!repo) return fail("HTTP 404: Not Found");
    const rest = match[2];
    if (method === "GET" && rest.startsWith("commits/"))
      return json({ sha: repo.commit ?? "c".repeat(40) });
    if (method === "GET" && rest.startsWith("compare/"))
      return json({ merge_base_commit: { sha: "base" } });
    if (method === "GET" && rest.startsWith("git/blobs/"))
      return json({
        encoding: "base64",
        content: Buffer.from(rest.slice(10), "hex").toString("base64"),
      });
    const files = repo.trees?.[/^git\/trees\/(\w+)/.exec(rest)?.[1]];
    if (method === "GET" && files)
      return json({
        truncated: false,
        tree: Object.entries(files).map(([path, text]) => ({
          ...{ path, mode: "100644", type: "blob" },
          sha: Buffer.from(text).toString("hex"),
        })),
      });
    if (method === "GET" && rest.startsWith("contents/")) {
      const text = repo.contents?.[rest.slice("contents/".length).split("?")[0]];
      return text === undefined
        ? fail("HTTP 404: Not Found")
        : json({ encoding: "base64", content: Buffer.from(text).toString("base64") });
    }
    const paged = /^(issues\/(\d+)\/comments|pulls\/(\d+)\/files)\?per_page=100&page=(\d+)$/.exec(
      rest,
    );
    if (method === "GET" && paged) {
      const all = paged[2]
        ? (repo.issueComments?.[paged[2]] ?? [])
        : (repo.pullData?.[paged[3]]?.files ?? []);
      const page = Number(paged[4]);
      return json(all.slice((page - 1) * 100, page * 100));
    }
    const pull = /^pulls\/(\d+)$/.exec(rest);
    if (method === "GET" && pull) {
      const data = repo.pullData?.[pull[1]];
      if (!data) return fail("HTTP 404: Not Found");
      const head = data.heads.length > 1 ? data.heads.shift() : data.heads[0];
      return json({
        ...{ state: "open", changed_files: data.count ?? data.files.length },
        ...{ head: { sha: head, ref: data.ref }, base: { sha: "base", ref: "main" } },
      });
    }
    if (method === "GET" && rest.startsWith("git/trees/"))
      return json({ truncated: repo.truncated === true, tree: repo.tree ?? [] });
    if (rest === "rulesets" && method === "GET")
      return json(
        repo.rulesets.map(({ id, name, target, enforcement }) => ({
          id,
          name,
          target,
          enforcement,
        })),
      );
    if (/^rules\/branches\/[^/]+$/.test(rest) && method === "GET")
      return json(
        repo.rulesets
          .filter((r) => r.enforcement === "active")
          .flatMap((r) => r.rules.map((rule) => ({ ...rule, ruleset_id: r.id }))),
      );
    if (rest.startsWith("rulesets") && method !== "GET" && !isAdmin(state))
      return fail("gh: Resource not accessible by integration (HTTP 403)");
    if (rest === "rulesets" && method === "POST") {
      const id = state.nextId++;
      const ruleset = { ...JSON.parse(input), id, updated_at: `t${id}` };
      repo.rulesets.push(ruleset);
      return json(viewRuleset(state, ruleset));
    }
    const one = /^rulesets\/(\d+)$/.exec(rest);
    if (one) {
      const ruleset = repo.rulesets.find((r) => r.id === Number(one[1]));
      if (!ruleset) return fail("HTTP 404: Not Found");
      if (method === "GET") return json(viewRuleset(state, ruleset));
      if (method === "PUT") {
        Object.assign(ruleset, JSON.parse(input), {
          id: ruleset.id,
          updated_at: `t${state.nextId++}`,
        });
        return json(viewRuleset(state, ruleset));
      }
    }
    if (method === "GET" && /^pulls\/comments(\?.*)?$/.test(rest))
      return json(Object.values(repo.threads).flatMap((t) => t.reviewComments ?? []));
    if (method === "GET" && /^milestones(\?.*)?$/.test(rest)) return json(repo.milestones ?? []);
    if (rest === "issues" && method === "POST") {
      const body = JSON.parse(input);
      const number =
        [...repo.issues, ...repo.pulls].reduce((max, r) => Math.max(max, r.number), 0) + 1;
      const url = `https://github.com/${match[1]}/issues/${number}`;
      const issue = {
        number,
        id: state.nextId,
        node_id: `I_fake${state.nextId++}`,
        title: body.title,
        body: body.body,
        state: "open",
        url,
        html_url: url,
        user: { login: state.login, type: state.appToken ? "Bot" : "User" },
        author_association: state.appToken ? "NONE" : "OWNER",
        labels: (body.labels ?? []).map((name) => ({ name })),
        milestone: (repo.milestones ?? []).find((m) => m.number === body.milestone) ?? null,
        assignees: (body.assignees ?? []).map((login) => ({ login })),
      };
      repo.issues.push(issue);
      return json(issue);
    }
    const page = /^issues\?(.*)$/.exec(rest);
    if (page && method === "GET") {
      const query = new URLSearchParams(page[1]);
      const size = Number(query.get("per_page") ?? 30);
      const start = (Number(query.get("page") ?? 1) - 1) * size;
      // As on GitHub, pull requests are listed here too.
      const rows = [...repo.issues, ...repo.pulls.map((p) => ({ ...p, pull_request: {} }))]
        .filter((r) => query.get("state") === "all" || (r.state ?? "open") === "open")
        .sort((a, b) => b.number - a.number);
      return json(rows.slice(start, start + size));
    }
    const thread = /^(issues|pulls)\/(\d+)(?:\/(comments|reviews))?(?:\?.*)?$/.exec(rest);
    if (thread && method === "GET") {
      const made = repo.issues.find((r) => r.number === Number(thread[2]) && r.node_id);
      const t = repo.threads?.[thread[2]] ?? (made && { issue: made });
      if (!t) return fail("HTTP 404: Not Found");
      if (thread[1] === "issues" && !thread[3]) return json(t.issue);
      if (thread[1] === "issues" && thread[3] === "comments") return json(t.comments ?? []);
      if (thread[1] === "pulls" && thread[3] === "reviews") return json(t.reviews ?? []);
      if (thread[1] === "pulls" && thread[3] === "comments") return json(t.reviewComments ?? []);
    }
    const reaction = /^issues\/(\d+)\/reactions$/.exec(rest);
    if (reaction && method === "POST") {
      repo.reactions.push({ issue: Number(reaction[1]), content: fields.content });
      return json({ id: state.nextId++, content: fields.content });
    }
    return fail(`fake gh: unsupported api ${method} ${path}`, 2);
  }
  return fail(`fake gh: unsupported command gh ${args.join(" ")}`, 2);
}

/** A Runner for unit tests: gh goes to the fake, git runs for real. */
export function fakeGithubRunner(state, realRunner) {
  return async (cmd, args, opts) => {
    if (cmd === "gh") return handle(state, args, { input: opts.input ?? "", cwd: opts.cwd });
    return realRunner(cmd, args, opts);
  };
}
