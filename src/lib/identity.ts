// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * Which account runs each gh call (ADR 0013). When the repository chose a
 * bot, every call runs as the bot, except the few that GitHub closes to all
 * Apps. Those run as the user, one call at a time, and are announced.
 *
 * A permission that the App could be granted is never a reason to fall back:
 * the call fails and names the permission.
 */
import type { ManifestBot } from "./manifest.ts";

export type Identity = "bot" | "user";

export const ACTION_CLASSES = {
  issues: { does: "work on issues, labels and reactions", permission: "issues: write" },
  pulls: { does: "read pull requests", permission: "pull_requests: write" },
  contents: { does: "read the repository", permission: "contents: write" },
  runs: { does: "read CI runs and logs", permission: "actions: read" },
  ruleset: { does: "manage rulesets", permission: "administration: write" },
  projects: { does: "use Projects", permission: "organization_projects: write" },
  repoCreate: { does: "create a repository for you", permission: null },
  session: { does: "report who is signed in", permission: null },
} as const;

export type ActionClass = keyof typeof ACTION_CLASSES;

/** The class of an allowlisted gh call. */
export function actionClassOf(args: string[]): ActionClass {
  const [noun = "", verb = ""] = args;
  if (noun === "project") return "projects";
  // Every registered GraphQL operation reads or writes Project data.
  if (noun === "api" && args.includes("graphql")) return "projects";
  if (noun === "api") {
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (path.includes("/rulesets")) return "ruleset";
    if (/\/pulls(\/|\?|$)/.test(path)) return "pulls";
    if (/\/(issues|labels|milestones)(\/|\?|$)/.test(path)) return "issues";
    if (path.includes("/actions/")) return "runs";
    return args.includes("user") ? "session" : "contents";
  }
  if (noun === "repo" && verb === "create") return "repoCreate";
  if (noun === "issue" || noun === "label") return "issues";
  if (noun === "pr") return "pulls";
  if (noun === "run") return "runs";
  if (noun === "repo") return "contents";
  return "session";
}

export interface Resolution {
  identity: Identity;
  /** Why no bot can do this; null when the bot runs it. */
  reason: string | null;
  doc: string | null;
}

/** The one table that decides. `ownerIsOrg` matters only for Projects. */
export function resolveIdentity(action: ActionClass, ownerIsOrg: boolean): Resolution {
  if (action === "projects" && !ownerIsOrg)
    return {
      identity: "user",
      reason: "use Projects owned by a personal account",
      doc: "https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps",
    };
  if (action === "repoCreate")
    return {
      identity: "user",
      reason: "create a repository that they are not installed on yet",
      doc: "https://docs.github.com/en/rest/authentication/endpoints-available-for-github-app-installation-access-tokens",
    };
  return { identity: "bot", reason: null, doc: null };
}

export function fallbackLine(login: string, resolution: Resolution): string {
  return `👤 Running as ${login}: bots can't ${resolution.reason} (${resolution.doc})`;
}

/** The fix for a bot call that GitHub refused, naming the permission to grant. */
export function permissionGap(action: ActionClass, login: string): string | null {
  const { permission } = ACTION_CLASSES[action];
  return permission === null
    ? null
    : `Grant ${login} the permission "${permission}" in the App's settings, then accept it in the installation. It is not run as you instead: the bot could do this.`;
}

/** How this run signs in; absent when the repository did not choose a bot. */
export interface BotSession {
  bot: Pick<ManifestBot, "login">;
  /** Mints the bot's token; called at most once per run. */
  token: () => Promise<string>;
  ownerIsOrg: boolean | null;
  /** Classes already announced in this run. */
  announced: Set<ActionClass>;
  announce: (line: string) => void;
}

/** Installation tokens have a fixed prefix, so a bot token passed by the caller is reused. */
export const isBotToken = (token: string | undefined): token is string =>
  token?.startsWith("ghs_") === true;
