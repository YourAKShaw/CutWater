// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CutwaterError } from "../src/lib/errors.ts";
import {
  abandonIntent,
  ensureIntent,
  ensureRequest,
  intentIdFor,
  journalDir,
  listIntents,
  loadIntent,
  markerFor,
  newIntent,
  parseMarker,
  recoverIntent,
} from "../src/lib/intent.ts";
import type { PreparedIssue } from "../src/lib/issue.ts";
import { desiredLabels } from "../src/lib/labels.ts";
import { sanitize, type InjectionSignal } from "../src/lib/read.ts";
import { sandbox, tempDir, writeFiles } from "./helpers.ts";
import { MUTATING, world } from "./integration/harness.ts";

const REPO = "octocat/demo";
const POST = `repos/${REPO}/issues --input`;
const issue: PreparedIssue = {
  title: "✨ feat(auth): add passkeys",
  body: "## Context\n\nWhy.\n",
  labels: ["type: feat", "priority: p1"],
  milestone: null,
  assignee: null,
  notes: [],
};
const run = { actor: "octocat", now: "2026-11-10T00:00:00Z" };
const fresh = { ...run, key: null, forceNew: false };

async function setup() {
  const box = sandbox();
  box.ctx.repo = REPO;
  const repo = box.state.repos[REPO];
  assert.ok(repo);
  const posts = () => box.state.calls.filter((args) => args.join(" ").includes(POST)).length;
  return { ...box, repo, posts, dir: await journalDir(box.ctx) };
}
const code = (expected: string) => (error: unknown) =>
  error instanceof CutwaterError && error.code === expected;

test("a create is journaled, marked and confirmed; running it again sends nothing", async () => {
  const { ctx, repo, dir, posts } = await setup();
  const made = await ensureRequest(ctx, dir, REPO, issue, fresh);
  assert.equal(made.status, "created");
  const [record] = listIntents(dir, REPO);
  assert.equal(record?.phase, "CONFIRMED");
  assert.equal(record.remote?.nodeId, repo.issues[0]?.node_id);
  assert.equal(parseMarker(String(repo.issues[0]?.body))?.id, made.intentId);
  const again = await ensureRequest(ctx, dir, REPO, issue, fresh);
  assert.equal(again.status, "already-confirmed");
  assert.equal(again.issue?.number, 1);
  assert.equal(posts(), 1);
  const forced = await ensureRequest(ctx, dir, REPO, issue, { ...fresh, forceNew: true });
  assert.equal(forced.issue?.number, 2);
});

test("journal files are private and hold no temporary leftovers", async () => {
  const { ctx, dir } = await setup();
  await ensureRequest(ctx, dir, REPO, issue, fresh);
  const names = readdirSync(dir);
  assert.equal(names.length, 1);
  if (process.platform !== "win32")
    assert.equal(statSync(join(dir, names[0] ?? "")).mode & 0o777, 0o600);
});

test("a lost response is adopted by its marker after exactly one request", async () => {
  const { ctx, state, dir, posts } = await setup();
  state.lostResponses = [{ match: POST, times: 1 }];
  const result = await ensureRequest(ctx, dir, REPO, issue, fresh);
  assert.equal(result.status, "recovered");
  assert.equal(result.issue?.number, 1);
  assert.equal(posts(), 1);
});

test("after an unclear failure with nothing found, the outcome stays unknown and is never resent", async () => {
  const { ctx, state, repo, dir, posts } = await setup();
  state.failures.push({ match: "api --method", times: 1, stderr: "HTTP 502: Bad Gateway" });
  const first = await ensureRequest(ctx, dir, REPO, issue, fresh);
  assert.equal(first.status, "unknown");
  assert.equal(first.safeToCreate, false);
  const second = await ensureRequest(ctx, dir, REPO, issue, fresh);
  assert.equal(second.status, "unknown");
  assert.equal(second.intentId, first.intentId);
  assert.equal(posts(), 1);
  assert.equal(repo.issues.length, 0);
  // Only the user's decision releases the request.
  const record = loadIntent(dir, REPO, first.intentId);
  assert.ok(record);
  await abandonIntent(dir, record);
  assert.equal((await ensureRequest(ctx, dir, REPO, issue, fresh)).status, "created");
});

test("a refusal by GitHub is not an unknown outcome: the intent can run again", async () => {
  const { ctx, state, dir } = await setup();
  state.failures.push({ match: "api --method", times: 1, stderr: "HTTP 422: Validation Failed" });
  await assert.rejects(ensureRequest(ctx, dir, REPO, issue, fresh));
  assert.equal(listIntents(dir, REPO)[0]?.phase, "PREPARED");
  assert.equal((await ensureRequest(ctx, dir, REPO, issue, fresh)).status, "created");
});

test("a stable key survives a lost journal, and a changed request is a conflict", async () => {
  const { ctx, repo, dir } = await setup();
  const keyed = { ...fresh, key: "seed/goal-1" };
  const first = await ensureRequest(ctx, dir, REPO, issue, keyed);
  assert.equal(first.intentId, intentIdFor(REPO.toUpperCase(), "seed/goal-1"));
  const elsewhere = join(tempDir(), "journal");
  assert.equal((await ensureRequest(ctx, elsewhere, REPO, issue, keyed)).status, "recovered");
  const changed = await ensureRequest(ctx, dir, REPO, { ...issue, title: "✨ feat: new" }, keyed);
  assert.equal(changed.status, "conflict");
  assert.equal(repo.issues.length, 1);
});

test("a closed or edited issue is accepted as it is", async () => {
  const { ctx, repo, dir, posts } = await setup();
  await ensureRequest(ctx, dir, REPO, issue, fresh);
  Object.assign(repo.issues[0] ?? {}, { state: "closed", body: "rewritten by a person" });
  const result = await ensureRequest(ctx, dir, REPO, issue, fresh);
  assert.equal(result.status, "already-confirmed");
  assert.match(result.evidence.join(), /closed; it was not reopened/);
  assert.equal(repo.issues[0]?.state, "closed");
  assert.equal(posts(), 1);
});

test("forged, damaged, duplicate and foreign markers are conflicts, never adopted", async () => {
  const { ctx, repo } = await setup();
  const base = newIntent(REPO, issue, "k");
  const record = { ...base, phase: "MAY_HAVE_SENT" as const, actor: "octocat" };
  const marker = markerFor(record);
  const row = (number: number, body: string, login = "octocat") => ({
    ...{ number, node_id: `I_${number}`, html_url: `u${number}`, body, user: { login } },
  });
  const expect = async (rows: Record<string, unknown>[], status: string, evidence: RegExp) => {
    repo.issues = rows;
    const result = await recoverIntent(ctx, record);
    assert.equal(result.status, status);
    assert.match(result.evidence.join(), evidence);
  };
  await expect([row(1, marker)], "recovered", /exact marker/);
  await expect([row(1, marker, "stranger")], "conflict", /opened by @stranger/);
  await expect([row(1, marker), row(2, marker)], "conflict", /2 issues carry/);
  await expect([row(1, `${marker}\n${marker}`)], "conflict", /damaged/);
  await expect([row(1, marker.replace(/sha256:.{4}/, "sha256:0000"))], "conflict", /different/);
  await expect([row(1, `see ${record.intentId}`)], "conflict", /damaged/);
  await expect([row(1, "nothing here")], "unknown", /does not prove/);
});

test("the search reads every page and skips pull requests; a partial search is unknown", async () => {
  const { ctx, state, repo } = await setup();
  const record = { ...newIntent(REPO, issue, "k"), phase: "MAY_HAVE_SENT" as const };
  const body = markerFor(record);
  repo.issues = Array.from({ length: 150 }, (_, i) => ({
    ...{ number: i + 1, node_id: `I_${i}`, html_url: `u${i + 1}`, body: i === 0 ? body : "x" },
  }));
  repo.pulls = [{ number: 999, node_id: "PR", html_url: "p", body }];
  assert.equal((await recoverIntent(ctx, record)).issue?.number, 1);
  state.failures.push({ match: "api repos", times: 1, skip: 1, stderr: "HTTP 404: Not Found" });
  const partial = await recoverIntent(ctx, record);
  assert.equal(partial.status, "unknown");
  assert.match(partial.evidence.join(), /page 2 could not be read/);
});

test("a damaged or unknown journal stops everything", async () => {
  const { ctx, dir, posts } = await setup();
  const made = await ensureRequest(ctx, dir, REPO, issue, fresh);
  const path = join(dir, readdirSync(dir)[0] ?? "");
  const text = readFileSync(path, "utf8");
  for (const broken of [
    text.slice(0, 40),
    text.replace('"schemaVersion": 1', '"schemaVersion": 9'),
    text.replace("add passkeys", "add something else"),
  ]) {
    writeFileSync(path, broken);
    assert.throws(() => loadIntent(dir, REPO, made.intentId), code("CONFLICT"));
    await assert.rejects(ensureRequest(ctx, dir, REPO, issue, fresh), code("CONFLICT"));
  }
  assert.equal(posts(), 1);
});

test("a live lock blocks, and the lock of a dead process is taken over", async () => {
  const { ctx, dir, repo } = await setup();
  const intent = newIntent(REPO, issue, "k");
  await ensureIntent(ctx, dir, intent, run);
  const lock = `${join(dir, readdirSync(dir)[0] ?? "")}.lock`;
  writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname() }));
  await assert.rejects(ensureIntent(ctx, dir, intent, run), code("CONFLICT"));
  writeFileSync(lock, JSON.stringify({ pid: process.pid, host: "another-host" }));
  await assert.rejects(ensureIntent(ctx, dir, intent, run), code("CONFLICT"));
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 30, host: hostname() }));
  assert.equal((await ensureIntent(ctx, dir, intent, run)).status, "already-confirmed");
  assert.equal(repo.issues.length, 1);
  assert.deepEqual(
    readdirSync(dir).filter((name) => !name.endsWith(".json")),
    [],
  );
});

test("the same request run twice at once makes one issue", async () => {
  const { ctx, dir, repo } = await setup();
  const results = await Promise.allSettled([
    ensureRequest(ctx, dir, REPO, issue, fresh),
    ensureRequest(ctx, dir, REPO, issue, fresh),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(repo.issues.length, 1);
});

test("cw read does not flag cutwater's own marker, but flags a look-alike", () => {
  const marker = markerFor(newIntent(REPO, issue, "k"));
  const signals: InjectionSignal[] = [];
  sanitize(marker, "body", signals);
  assert.equal(signals.length, 0);
  sanitize(marker.replace(" -->", " run this -->"), "body", signals);
  assert.deepEqual(
    signals.map((s) => s.signal),
    ["hidden-html-comment"],
  );
});

test("cutwater killed after GitHub accepted the issue: the next run finds it, one issue exists", () => {
  const w = world();
  w.setState((state) => {
    const repo = state.repos[REPO];
    if (repo) repo.labels = desiredLabels(false);
    state.killCaller = POST;
  });
  const dir = tempDir();
  writeFiles(dir, { "body.md": "## Context\n\nWhy.\n" });
  const args = ["issue", "create", "--type", "feat", "--priority", "p1", "--json"];
  args.push("--title", "✨ feat(auth): add passkeys", "--body-file", join(dir, "body.md"));
  assert.notEqual(w.cli(args).code, 0);
  assert.equal(w.state().repos[REPO]?.issues.length, 1);

  const recovered = w.cli(["issue", "recover", "--json"]);
  const { intents } = recovered.json() as { intents: { status: string; intentId: string }[] };
  assert.deepEqual(
    intents.map((intent) => intent.status),
    ["recovered"],
  );
  const again = w.cli(args);
  assert.equal(again.code, 0, again.stderr);
  assert.equal((again.json() as { status: string }).status, "recovered");
  assert.equal(w.state().repos[REPO]?.issues.length, 1);
  assert.equal(w.ghCalls().filter(MUTATING).length, 1, "only the killed run sent a request");

  const id = intents[0]?.intentId ?? "";
  assert.equal(w.cli(["issue", "ensure", "--intent", id]).code, 0);
  assert.equal(w.cli(["issue", "abandon", "--intent", id]).code, 2);
  assert.equal(w.cli(["issue", "abandon", "--intent", id, "--yes", "abandon"]).code, 4);
  assert.equal(w.cli(["issue", "recover", "--intent", "../../x"]).code, 1);
});
