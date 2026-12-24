// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * Which GitHub App bots `cw read` treats like collaborators. The list comes
 * only from files the maintainer controls: the manifest and a user-level
 * config. It never comes from the text being read. GitHub reports a bot's
 * author association as NONE, so without this list a maintainer's own bot
 * is withheld like a stranger.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { botListProblems } from "./botlist.ts";
import { CutwaterError } from "./errors.ts";
import { readText } from "./fsutil.ts";
import { readManifest } from "./manifest.ts";

export interface TrustList {
  /** The maintainer's own bots: their text is treated like a collaborator's. */
  bots: ReadonlySet<string>;
  /** Third-party review bots this repository opted in to. */
  reviewers: ReadonlySet<string>;
}

export const NO_TRUST: TrustList = { bots: new Set(), reviewers: new Set() };

export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "cutwater", "config.json");
}

/** `trustedBots` from the user-level config; a broken file is an error, not silence. */
function userTrustedBots(path: string): string[] {
  const text = readText(path);
  if (text === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CutwaterError("VALIDATION", `${path} is not valid JSON: ${(error as Error).message}`);
  }
  const list = (parsed as { trustedBots?: unknown } | null)?.trustedBots;
  if (list === undefined) return [];
  const problems = botListProblems("trustedBots", list);
  if (problems.length > 0)
    throw new CutwaterError("VALIDATION", `${path} is invalid: ${problems.join("; ")}`);
  return list as string[];
}

export function loadTrust(root: string, configPath = userConfigPath()): TrustList {
  const choices = readManifest(root).manifest?.choices;
  return {
    bots: new Set([...(choices?.trustedBots ?? []), ...userTrustedBots(configPath)]),
    // Per repository only: a reviewer's risk depends on who can open pull requests here.
    reviewers: new Set(choices?.trustedReviewers ?? []),
  };
}
