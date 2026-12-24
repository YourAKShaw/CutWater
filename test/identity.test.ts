// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderPrBody } from "../src/lib/body.ts";
import type { CutwaterError } from "../src/lib/errors.ts";
import { gh, type RunResult } from "../src/lib/exec.ts";
import { actionClassOf, resolveIdentity, type ActionClass } from "../src/lib/identity.ts";
import { testContext } from "./helpers.ts";

const REPO = "octocat/demo";

test("each gh call has one action class", () => {
  const cases: [string, ActionClass][] = [
    ["issue list", "issues"],
    ["label create x", "issues"],
    [`api repos/${REPO}/issues/1/reactions`, "issues"],
    [`api repos/${REPO}/milestones?state=open`, "issues"],
    ["pr list", "pulls"],
    [`api repos/${REPO}/pulls/comments?per_page=100`, "pulls"],
    ["run view 1", "runs"],
    [`api repos/${REPO}/rulesets`, "ruleset"],
    [`api repos/${REPO}`, "contents"],
    ["repo view", "contents"],
    ["repo create x", "repoCreate"],
    ["project view 1", "projects"],
    ["api graphql --input -", "projects"],
    ["api user", "session"],
    ["auth status", "session"],
  ];
  for (const [call, expected] of cases)
    assert.equal(actionClassOf(call.split(" ")), expected, call);
});

test("only calls that GitHub closes to Apps fall back to the user", () => {
  assert.equal(resolveIdentity("projects", false).identity, "user");
  assert.equal(resolveIdentity("projects", true).identity, "bot");
  assert.equal(resolveIdentity("repoCreate", true).identity, "user");
  for (const action of ["issues", "pulls", "contents", "runs", "ruleset", "session"] as const)
    assert.equal(resolveIdentity(action, false).identity, "bot", action);
});

function session(
  answer: (args: string[], token: string | undefined) => Partial<RunResult> = () => ({}),
) {
  const seen: [string, string | undefined][] = [];
  const lines: string[] = [];
  let minted = 0;
  const ctx = testContext({
    runner: (_cmd, args, opts) => {
      const token = opts.env?.GH_TOKEN;
      seen.push([args.slice(0, 2).join(" "), token]);
      const stdout =
        args[1] === "user"
          ? '{"login":"octocat"}'
          : args[1] === `repos/${REPO}`
            ? '{"owner":{"type":"User"}}'
            : "[]";
      return Promise.resolve({ code: 0, stdout, stderr: "", ...answer(args, token) });
    },
  });
  ctx.repo = REPO;
  ctx.session = {
    bot: { login: "octo-bot[bot]" },
    token: () => Promise.resolve(`bot-token-${++minted}`),
    ...{ ownerIsOrg: null, announced: new Set<ActionClass>() },
    announce: (line) => void lines.push(line),
  };
  return { ctx, seen, lines };
}

const ISSUES = ["issue", "list", "--repo", REPO];
const BOARD = ["project", "view", "1", "--owner", "octocat", "--format", "json"];

test("a fallback covers one call, is announced once, and the bot takes over again", async () => {
  const { ctx, seen, lines } = session();
  await gh(ctx, ISSUES);
  await gh(ctx, BOARD);
  await gh(ctx, BOARD);
  await gh(ctx, ISSUES);
  const calls = seen.filter(([call]) => /^(issue|project)/.test(call)).map(([, token]) => token);
  assert.match(calls[0] ?? "", /^bot-token/);
  assert.deepEqual(calls.slice(1, 3), ["", ""]);
  assert.match(calls[3] ?? "", /^bot-token/);
  assert.deepEqual(lines, [
    "👤 Running as octocat: bots can't use Projects owned by a personal account (https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps)",
  ]);
});

test("a permission the App lacks is named and never retried as the user", async () => {
  const { ctx, seen, lines } = session(() => ({
    code: 1,
    stderr: "HTTP 403: Resource not accessible by integration",
  }));
  await assert.rejects(gh(ctx, ISSUES), (error: CutwaterError) => {
    assert.equal(error.code, "SCOPE");
    assert.match(error.remediation, /octo-bot\[bot\] the permission "issues: write"/);
    return true;
  });
  assert.equal(seen.length, 1);
  assert.deepEqual(lines, []);
});

test("a user without the scope gets the exact refresh command", async () => {
  const { ctx } = session((args) =>
    args[0] === "project"
      ? { code: 1, stderr: "error: your authentication token is missing required scopes [project]" }
      : {},
  );
  await assert.rejects(gh(ctx, BOARD), (error: CutwaterError) => {
    assert.match(error.remediation, /gh auth refresh -s project/);
    return true;
  });
});

test("the PR body records fallbacks", () => {
  const body = renderPrBody({
    ...{ summary: "s", issue: 1, changes: ["c"], testing: [], notVerified: ["n"] },
    identity: ["👤 Running as octocat: x"],
  });
  assert.match(body, /## Run as the user\n\n- 👤 Running as octocat: x\n/);
});
