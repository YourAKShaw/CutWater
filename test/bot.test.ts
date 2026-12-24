// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  appJwt,
  botGuide,
  loadBotConfig,
  mintToken,
  REQUIRED_PERMISSIONS,
  verifyBot,
  type Fetch,
} from "../src/lib/bot.ts";
import { withBot, type Manifest, validateManifest } from "../src/lib/manifest.ts";
import { audit } from "../src/lib/audit.ts";
import { sandbox, tempDir } from "./helpers.ts";

const REPO = "octocat/demo";
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function config(key = PEM) {
  const dir = tempDir("cutwater-bot-");
  const keyPath = join(dir, "key.pem");
  writeFileSync(keyPath, key, { mode: 0o600 });
  const path = join(dir, "github-app.json");
  writeFileSync(path, JSON.stringify({ appId: 7, privateKeyPath: keyPath }));
  const loaded = loadBotConfig(path);
  assert.ok(loaded);
  return { loaded, path, keyPath };
}

interface Call {
  url: string;
  method: string;
  body?: string;
}

function github(over: object = {}, status = 200) {
  const calls: Call[] = [];
  const installation = {
    ...{ id: 42, app_slug: "octo-bot", suspended_at: null },
    ...{ permissions: { ...REQUIRED_PERMISSIONS }, ...over },
  };
  const fetchImpl: Fetch = (url, { method, body }) => {
    calls.push({ url, method, ...(body === undefined ? {} : { body }) });
    const answer = method === "POST" ? { token: "tok_secret" } : installation;
    return Promise.resolve({ status, json: () => Promise.resolve(answer) });
  };
  return { calls, fetchImpl };
}

test("the App signature is a valid RS256 token that lasts under ten minutes", () => {
  const [head = "", body = "", signature = ""] = appJwt(7, pair.privateKey, 1000).split(".");
  const claims = JSON.parse(Buffer.from(body, "base64url").toString()) as Record<string, unknown>;
  assert.deepEqual(claims, { iat: 940, exp: 1480, iss: "7" });
  const data = Buffer.from(`${head}.${body}`);
  assert.ok(verify("sha256", data, pair.publicKey, Buffer.from(signature, "base64url")));
});

test("verify reports the bot and mints a token for this repository only", async () => {
  const { calls, fetchImpl } = github();
  const report = await verifyBot(config().loaded, REPO, fetchImpl);
  assert.equal(report.bot.login, "octo-bot[bot]");
  assert.deepEqual(report.missing, []);
  assert.ok(report.optionalMissing.some((line) => line.startsWith("workflows: write")));
  assert.ok(!JSON.stringify(report).includes("tok_secret"));
  assert.deepEqual(
    calls.map((call) => [call.method, call.url, call.body]),
    [
      ["GET", `https://api.github.com/repos/${REPO}/installation`, undefined],
      [
        ...["POST", "https://api.github.com/app/installations/42/access_tokens"],
        '{"repositories":["demo"]}',
      ],
    ],
  );
  assert.equal(await mintToken(config().loaded, REPO, github().fetchImpl), "tok_secret");
});

test("missing permissions are named", async () => {
  const { fetchImpl } = github({ permissions: { contents: "read", metadata: "read" } });
  const report = await verifyBot(config().loaded, REPO, fetchImpl);
  assert.deepEqual(report.missing, ["contents: write", "issues: write", "pull_requests: write"]);
});

test("each way a bot can be broken has its own message (security)", async () => {
  const run = (key?: string, over?: object, status?: number) =>
    verifyBot(config(key).loaded, REPO, github(over, status).fetchImpl);
  await assert.rejects(run(PEM, {}, 404), /not installed on octocat\/demo/);
  await assert.rejects(run(PEM, {}, 401), /rejected the App's signature/);
  await assert.rejects(run(PEM, {}, 502), /HTTP 502/);
  await assert.rejects(run(PEM, { suspended_at: "2026-01-01" }), /suspended/);
  await assert.rejects(run("secret-garbage"), (error: Error) => {
    assert.match(error.message, /not a private key/);
    return !error.message.includes("secret-garbage");
  });
  const open = config();
  chmodSync(open.keyPath, 0o644);
  if (process.platform !== "win32")
    await assert.rejects(verifyBot(open.loaded, REPO, github().fetchImpl), /other users can read/);
});

test("broken settings are errors, and missing ones are null", () => {
  const { path } = config();
  assert.equal(loadBotConfig(`${path}.none`), null);
  writeFileSync(path, "{");
  assert.throws(() => loadBotConfig(path), /not valid JSON/);
  writeFileSync(path, '{"appId":1,"privateKeyPath":"key.pem"}');
  assert.throws(() => loadBotConfig(path), /absolute/);
});

test("the guide fills in the owner, repository and permissions", () => {
  const user = botGuide(REPO, false, "/home/o/.config/cutwater/github-app.json");
  assert.match(user, /https:\/\/github\.com\/settings\/apps\/new\?name=octocat-bot&/);
  assert.match(user, /issues=write&pull_requests=write/);
  assert.match(user, /pick only demo/);
  assert.match(user, /chmod 600 '\/home\/o\/\.config\/cutwater\/github-app\.pem'/);
  const org = botGuide("acme/app", true);
  assert.match(org, /organizations\/acme\/settings\/apps\/new\?.*organization_projects=write/);
});

test("recording a bot keeps the manifest valid, and a second time changes nothing", () => {
  const bot = {
    ...{ slug: "octo-bot", login: "octo-bot[bot]", installationId: 42 },
    permissions: { issues: "write" },
  };
  for (const version of ["v1", "v2"]) {
    const file = new URL(`./fixtures/manifest/${version}.json`, import.meta.url);
    const before = JSON.parse(readFileSync(file, "utf8")) as Manifest;
    const after = withBot(before, bot, "2026-12-24T00:00:00Z");
    assert.deepEqual(validateManifest(after), []);
    assert.equal(withBot(after, bot, "2027-01-01T00:00:00Z"), after);
    assert.notDeepEqual(
      validateManifest({ ...after, choices: { ...after.choices, identity: "user" } }),
      [],
    );
  }
});

test("A20 fails only for a bot that is chosen and broken", async () => {
  const box = sandbox();
  const item = async (change: (manifest: Manifest) => void) => {
    const file = new URL("./fixtures/manifest/v2.json", import.meta.url);
    const manifest = JSON.parse(readFileSync(file, "utf8")) as Manifest;
    change(manifest);
    mkdirSync(join(box.root, ".github"), { recursive: true });
    writeFileSync(join(box.root, ".github/cutwater.json"), JSON.stringify(manifest));
    const report = await audit(box.ctx, {
      ...{ root: box.root, repo: REPO, repoInfo: null, offline: true, acceptOrgDefaults: false },
    });
    return report.items.find((entry) => entry.id === "A20");
  };
  assert.equal((await item(() => undefined))?.status, "n/a");
  assert.equal((await item((m) => void (m.choices.identity = "user")))?.status, "n/a");
  assert.equal((await item((m) => void (m.choices.identity = "bot")))?.status, "fail");
});
