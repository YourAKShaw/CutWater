// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * The user's own GitHub App bot (ADR 0012): find its local settings, check
 * live that it works for one repository, and mint short-lived tokens for it.
 *
 * This is the only file that talks to GitHub without gh, because gh cannot
 * sign in as an App. It calls one fixed host, and three endpoints. The
 * private key and the tokens never reach a log, an error or the manifest.
 */
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { CutwaterError } from "./errors.ts";
import { readText } from "./fsutil.ts";
import type { ManifestBot } from "./manifest.ts";
import { userConfigPath } from "./trust.ts";

const API = "https://api.github.com";
const TIMEOUT_MS = 15_000;

/** What the task loop needs. Anything less makes the bot fail part-way through a task. */
export const REQUIRED_PERMISSIONS = {
  metadata: "read",
  contents: "write",
  issues: "write",
  pull_requests: "write",
} as const;

/** Needed only for the named feature; missing ones are reported, never an error. */
export const OPTIONAL_PERMISSIONS = {
  checks: { level: "read", for: "reading CI results" },
  actions: { level: "read", for: "reading CI logs" },
  workflows: { level: "write", for: "pushing workflow files" },
  administration: { level: "write", for: "creating a ruleset" },
  organization_projects: { level: "write", for: "Projects owned by an organization" },
} as const;

export interface BotConfig {
  path: string;
  appId: number;
  privateKeyPath: string;
}

export type Fetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
    redirect: "error";
  },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export function botConfigPath(): string {
  return join(dirname(userConfigPath()), "github-app.json");
}

const invalid = (message: string, fix = "Run `cw bot guide`") =>
  new CutwaterError("VALIDATION", message, undefined, fix);

/** The App settings on this machine; null when there are none. */
export function loadBotConfig(path = botConfigPath()): BotConfig | null {
  const text = readText(path);
  if (text === null) return null;
  let value: { appId?: unknown; privateKeyPath?: unknown } | null;
  try {
    value = JSON.parse(text) as typeof value;
  } catch {
    throw invalid(`${path} is not valid JSON`);
  }
  const appId = Number(value?.appId);
  if (!Number.isSafeInteger(appId) || appId <= 0) throw invalid(`${path}: appId must be a number`);
  if (typeof value?.privateKeyPath !== "string" || value.privateKeyPath === "")
    throw invalid(`${path}: privateKeyPath must be a path`);
  const keyPath = value.privateKeyPath.replace(/^~(?=\/|$)/, homedir());
  if (!isAbsolute(keyPath))
    throw invalid(`${path}: privateKeyPath must be absolute or start with ~/`);
  return { path, appId, privateKeyPath: keyPath };
}

function readKey(path: string): KeyObject {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    throw invalid(`the private key ${path} does not exist`);
  }
  if (process.platform !== "win32" && (mode & 0o077) !== 0)
    throw invalid(`other users can read the private key ${path}`, `Run \`chmod 600 ${path}\``);
  try {
    return createPrivateKey(readText(path) ?? "");
  } catch {
    // The parser's own message can quote the file, so it is dropped.
    throw invalid(`${path} is not a private key in PEM format`);
  }
}

/** A nine-minute App token. GitHub allows ten; `iat` is backdated for clock drift. */
export function appJwt(appId: number, key: KeyObject, nowSeconds: number): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = { iat: nowSeconds - 60, exp: nowSeconds + 480, iss: String(appId) };
  const data = `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}`;
  return `${data}.${sign("sha256", Buffer.from(data), key).toString("base64url")}`;
}

interface Installation {
  id: number;
  app_slug: string;
  permissions: Record<string, string>;
  suspended_at: string | null;
}

class AppClient {
  private readonly jwt: string;
  private readonly fetchImpl: Fetch;

  constructor(config: BotConfig, fetchImpl: Fetch) {
    this.jwt = appJwt(config.appId, readKey(config.privateKeyPath), Math.floor(Date.now() / 1000));
    this.fetchImpl = fetchImpl;
  }

  async call<T>(method: "GET" | "POST", path: string, body?: object): Promise<T | null> {
    let response: Awaited<ReturnType<Fetch>>;
    try {
      response = await this.fetchImpl(`${API}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.jwt}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "cutwater",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "error",
      });
    } catch {
      throw new CutwaterError("REMOTE", "api.github.com could not be reached");
    }
    if (response.status === 404) return null;
    if (response.status === 401)
      throw invalid(
        "GitHub rejected the App's signature",
        "Check appId, the private key and this computer's clock; `cw bot guide` shows the setup",
      );
    if (response.status >= 300)
      throw new CutwaterError(
        "REMOTE",
        `GitHub answered HTTP ${response.status} for ${method} ${path}`,
      );
    return (await response.json()) as T;
  }

  async installation(repo: string): Promise<Installation> {
    const found = await this.call<Installation>("GET", `/repos/${repo}/installation`);
    if (found === null)
      throw invalid(
        `the App is not installed on ${repo}`,
        "Install it on this repository: App settings → Install App",
      );
    if (found.suspended_at)
      throw invalid(
        "the App's installation is suspended",
        "Unsuspend it in the installation settings",
      );
    return found;
  }

  /** A one-hour token that reaches only `repo`, whatever else the App is installed on. */
  async token(installation: number, repo: string): Promise<string> {
    const answer = await this.call<{ token: string }>(
      "POST",
      `/app/installations/${installation}/access_tokens`,
      { repositories: [repo.split("/")[1]] },
    );
    if (typeof answer?.token !== "string")
      throw new CutwaterError("REMOTE", "GitHub returned no installation token");
    return answer.token;
  }
}

const RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };
const covers = (granted: string | undefined, needed: string) =>
  (RANK[granted ?? ""] ?? 0) >= (RANK[needed] ?? 0);

export interface BotReport {
  bot: ManifestBot;
  /** Required permissions the installation lacks, such as "issues: write". */
  missing: string[];
  /** Optional ones it lacks, with the feature that needs them. */
  optionalMissing: string[];
}

const realFetch: Fetch = (url, init) => fetch(url, init);

/** Mint a token and compare the granted permissions. Changes nothing on GitHub. */
export async function verifyBot(
  config: BotConfig,
  repo: string,
  fetchImpl: Fetch = realFetch,
): Promise<BotReport> {
  const client = new AppClient(config, fetchImpl);
  const installation = await client.installation(repo);
  await client.token(installation.id, repo);
  const granted = installation.permissions;
  return {
    bot: {
      slug: installation.app_slug,
      login: `${installation.app_slug}[bot]`,
      installationId: installation.id,
      permissions: Object.fromEntries(
        Object.entries(granted).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ),
    },
    missing: Object.entries(REQUIRED_PERMISSIONS)
      .filter(([name, level]) => !covers(granted[name], level))
      .map(([name, level]) => `${name}: ${level}`),
    optionalMissing: Object.entries(OPTIONAL_PERMISSIONS)
      .filter(([name, need]) => !covers(granted[name], need.level))
      .map(([name, need]) => `${name}: ${need.level} (${need.for})`),
  };
}

export async function mintToken(
  config: BotConfig,
  repo: string,
  fetchImpl: Fetch = realFetch,
): Promise<string> {
  const client = new AppClient(config, fetchImpl);
  return client.token((await client.installation(repo)).id, repo);
}

/** Manual steps with this user's and repository's values filled in, for any agent or none. */
export function botGuide(repo: string, ownerIsOrg: boolean, configPath = botConfigPath()): string {
  const [owner = "", name = ""] = repo.split("/");
  const query = new URLSearchParams({
    // App names are global and at most 34 characters.
    name: `${owner}-bot`.slice(0, 34),
    description: `Runs CutWater for ${repo}`,
    url: `https://github.com/${repo}`,
    public: "false",
    webhook_active: "false",
    ...REQUIRED_PERMISSIONS,
    checks: "read",
    actions: "read",
    workflows: "write",
    ...(ownerIsOrg ? { organization_projects: "write" } : {}),
  });
  const settings = ownerIsOrg
    ? `https://github.com/organizations/${owner}/settings/apps`
    : "https://github.com/settings/apps";
  const dir = dirname(configPath);
  const key = join(dir, "github-app.pem");
  return `🤖 Set up your own GitHub App bot for ${repo}

An App must be created by you, in the browser. No agent can do steps 1 to 3.

1. Open this link while signed in as ${ownerIsOrg ? `an owner of ${owner}` : owner}. The form is filled in; the name must be unique on GitHub, so change it if it is taken. Then choose "Create GitHub App".
   ${settings}/new?${query.toString()}

   Required permissions: Metadata read; Contents, Issues and Pull requests read and write.
   Optional: Checks and Actions read (CI results), Workflows write (pushing workflow files)${ownerIsOrg ? ", organization Projects write (the board)" : ""}.
   ${ownerIsOrg ? "" : "A Project owned by a personal account cannot be reached by any App.\n   "}Leave the webhook off.

2. On the App's page, note the App ID. Under "Private keys", choose "Generate a private key". The browser downloads a .pem file.

3. Under "Install App", install it on ${owner}. Choose "Only select repositories" and pick only ${name}.

4. Store the key where only you can read it, and tell CutWater where it is. Replace the two values in <>:

   mkdir -p -m 700 '${dir}'
   mv '<downloaded .pem file>' '${key}'
   chmod 600 '${key}'
   printf '{"appId": %s, "privateKeyPath": "%s"}\\n' '<App ID>' '${key}' > '${configPath}'

   Never paste the key into a chat, an issue or a repository.

5. Check it: cw bot verify --record

After that, run gh as the bot with a one-hour token, which is never stored or shown:
   GH_TOKEN="$(cw bot token)" gh issue list --repo ${repo}
`;
}
