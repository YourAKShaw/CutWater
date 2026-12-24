// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validateManifest, withGuard, type Manifest } from "../src/lib/manifest.ts";
import type { ManifestMergeGuard } from "../src/lib/manifest.ts";
import {
  desiredGuard,
  ensureGuard,
  guardStatus,
  judgeGuard,
  planGuard,
  type GuardRuleset,
} from "../src/lib/mergeguard.ts";
import { desiredRuleset, findRuleset } from "../src/lib/ruleset.ts";
import { tryUpdateDefaultBranch } from "./fake-gh/fake-github.mjs";
import { sandbox } from "./helpers.ts";
import { MUTATING, prepare, world } from "./integration/harness.ts";

const REPO = "octocat/demo";
const USERS = {
  octocat: { id: 1, type: "User" },
  "octo-agent": { id: 2, type: "User" },
  acme: { id: 3, type: "Organization" },
};
const OPTS = { human: "octocat", agent: "octo-agent", branch: "main" };
const V2 = JSON.parse(
  readFileSync(new URL("./fixtures/manifest/v2.json", import.meta.url), "utf8"),
) as Manifest;

function setup() {
  const box = sandbox();
  box.ctx.repo = REPO;
  box.state.users = USERS;
  const repo = box.state.repos[REPO];
  assert.ok(repo);
  repo.rulesets.push({ ...desiredRuleset(), id: 5, updated_at: "t5" });
  const apply = async () => ensureGuard(box.ctx, REPO, await planGuard(box.ctx, REPO, OPTS));
  const writes = () => box.state.calls.filter((args) => MUTATING(args)).length;
  return { ...box, repo, apply, writes };
}

test("GitHub's rules then refuse the agent every way in, and let the person merge a PR", async () => {
  const { state, apply } = setup();
  const attempt = (login: string, viaPullRequest: boolean) =>
    tryUpdateDefaultBranch(state, REPO, login, { viaPullRequest }).allowed;
  assert.equal(attempt("octo-agent", true), true, "the baseline alone does not stop a merge");
  await apply();
  // An approval or passing checks change nothing: the update rule does not look at them.
  assert.equal(attempt("octo-agent", true), false);
  assert.equal(attempt("octo-agent", false), false);
  assert.equal(attempt("octocat", true), true);
  assert.equal(attempt("octocat", false), false, "the baseline still binds the person");
});

test("one account cannot be both the person and the agent, whatever its tokens", async () => {
  const { ctx, writes } = setup();
  await assert.rejects(
    planGuard(ctx, REPO, { ...OPTS, agent: "OctoCat" }),
    /cannot tell them apart/,
  );
  await assert.rejects(planGuard(ctx, REPO, { ...OPTS, human: "acme" }), /not a person/);
  assert.equal(writes(), 0);
});

test("a second run changes nothing; a hand edit is shown before it is replaced", async () => {
  const { ctx, repo, apply, writes } = setup();
  await apply();
  const count = writes();
  assert.equal((await planGuard(ctx, REPO, OPTS)).action, "none");
  await apply();
  assert.equal(writes(), count);
  const guard = repo.rulesets[1] as unknown as GuardRuleset;
  guard.bypass_actors?.push({ actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "always" });
  const plan = await planGuard(ctx, REPO, OPTS);
  assert.equal(plan.action, "update");
  assert.match(plan.diff.join(), /RepositoryRole 5 \(always\)/);
  assert.equal(writes(), count);
});

test("a second update restriction is a conflict, not a lockout", async () => {
  const { ctx, repo } = setup();
  const other = { name: "theirs", target: "branch", enforcement: "active", updated_at: "t9" };
  repo.rulesets.push({ ...other, id: 9, rules: [{ type: "update" }] });
  await assert.rejects(planGuard(ctx, REPO, OPTS), /lock everybody out/);
});

test("a create whose answer was lost is found, not repeated", async () => {
  const { state, repo, apply } = setup();
  state.lostResponses = [{ match: `api --method POST repos/${REPO}/rulesets`, times: 1 }];
  const live = await apply();
  assert.ok(live);
  assert.equal(repo.rulesets.length, 2);
});

test("the guard never counts as the baseline ruleset", async () => {
  const { ctx, repo, apply } = setup();
  await apply();
  repo.rulesets.shift();
  assert.equal((await findRuleset(ctx, REPO)).ruleset, null);
});

test("enforced needs every fact; each missing one is named", () => {
  const human = { login: "octocat", id: 1 };
  const recorded: ManifestMergeGuard = {
    ...{ human, agent: "octo-bot[bot]", rulesetId: 7, branch: "main", updatedAt: "t7" },
    denial: { evidence: "https://github.com/octocat/demo/pull/1", recordedAt: "x" },
  };
  // What the agent sees: no bypass_actors, because it cannot edit rulesets.
  const hidden: Partial<GuardRuleset> = { ...desiredGuard(human) };
  delete hidden.bypass_actors;
  const live = {
    ...hidden,
    ...{ id: 7, updated_at: "t7", current_user_can_bypass: "never" },
  } as GuardRuleset;
  const judge = (
    change: Partial<GuardRuleset> | null = {},
    { viewer = "octo-bot[bot]", stored = null as string | null, record = recorded } = {},
  ) => {
    const status = judgeGuard(record, viewer, change && { ...live, ...change }, stored);
    return `${status.state}: ${status.reasons.join("; ")}`;
  };
  assert.match(judge(), /^enforced/);
  assert.match(judge(null), /^drifted: .*no longer exists/);
  assert.match(judge({ enforcement: "disabled" }), /^drifted: enforcement/);
  assert.match(judge({ updated_at: "t8" }), /^drifted: .*edited/);
  assert.match(judge({ id: 8 }), /^drifted/);
  assert.match(judge({ rules: [] }), /^drifted: rules/);
  assert.match(judge({ current_user_can_bypass: "always" }), /^advisory: .*can bypass/);
  const actors = desiredGuard(human).bypass_actors ?? [];
  assert.match(judge({ bypass_actors: actors }), /^advisory: .*can edit rulesets/);
  assert.match(judge({}, { stored: "octocat" }), /^advisory: .*also signed in as octocat/);
  assert.match(judge({}, { viewer: "octocat" }), /^advisory: .*signed in as octocat/);
  assert.match(judge({}, { viewer: "someone" }), /^unknown/);
  const silent = { ...live };
  delete silent.current_user_can_bypass;
  assert.equal(judgeGuard(recorded, "octo-bot[bot]", silent, null).state, "unknown");
  const unproven = { ...recorded };
  delete unproven.denial;
  assert.match(judge({}, { record: unproven }), /^advisory: no refused merge/);
});

test("an unreadable or unsupported ruleset API is never enforced", async () => {
  const guard = { human: { login: "octocat", id: 1 }, agent: "a", rulesetId: 7, branch: "main" };
  const manifest = { ...V2, mergeGuard: { ...guard, updatedAt: "t7" } };
  for (const [stderr, state] of [
    ["gh: Upgrade to GitHub Pro or make this repository public (HTTP 403)", "unavailable"],
    ["gh: Resource not accessible by integration (HTTP 403)", "unknown"],
  ] as const) {
    const { ctx, state: github } = setup();
    github.failures.push({ match: `api repos/${REPO}/rulesets`, times: 9, stderr });
    assert.equal((await guardStatus(ctx, REPO, manifest))?.state, state);
  }
  assert.equal(await guardStatus(setup().ctx, REPO, V2), null);
});

test("an edited ruleset voids the recorded refusal", () => {
  const facts = { human: { login: "octocat", id: 1 }, agent: "a", rulesetId: 7, branch: "main" };
  const denial = { evidence: "https://github.com/octocat/demo/pull/1", recordedAt: "x" };
  const first = withGuard(V2, { ...facts, updatedAt: "t7", denial }, "2026-12-24T00:00:00Z");
  assert.deepEqual(validateManifest(first), []);
  const same = withGuard(first, { ...facts, updatedAt: "t7" }, "2026-12-25T00:00:00Z");
  assert.equal(same, first);
  const edited = withGuard(first, { ...facts, updatedAt: "t8" }, "2026-12-25T00:00:00Z");
  assert.equal(edited.mergeGuard?.denial, undefined);
});

test("cw merge-guard: gated, recorded after the check, and honest about the state", () => {
  const w = world();
  w.setState((state) => void (state.users = USERS));
  const files = prepare(w);
  assert.equal(w.cli(["apply", "--plan", files.plan, "--yes", "none"]).code, 0);
  const args = ["merge-guard", "ensure", "--human", "octocat", "--agent", "octo-agent"];
  const count = () => w.ghCalls().filter(MUTATING).length;
  const before = count();
  assert.equal(w.cli(args).code, 2);
  assert.equal(w.cli([...args, "--dry-run"]).code, 0);
  assert.equal(count(), before);
  assert.match(w.cli(["merge-guard", "status"]).stdout, /No merge guard/);
  const done = w.cli([...args, "--yes", "merge-guard"]);
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /advisory/);
  assert.equal(count(), before + 1);
  assert.match(w.cli(args).stdout, /unchanged/);
  assert.equal(count(), before + 1);
  assert.match(w.cli(["audit"]).stdout, /❌ A19 .*advisory/);
  const proof = ["merge-guard", "record-denial", "--evidence"];
  assert.equal(w.cli([...proof, "https://github.com/else/where/pull/1"]).code, 1);
  assert.equal(w.cli([...proof, `https://github.com/${REPO}/pull/1`]).code, 2);
});
