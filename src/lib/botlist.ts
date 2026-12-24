// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/** Validation of GitHub App bot logins, shared by answers, manifest and trust. */

/** Exact `<app-slug>[bot]`; people cannot register a login with brackets. */
export const BOT_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\[bot\]$/;

/** Problems with a list of bot logins; empty means valid. */
export function botListProblems(name: string, value: unknown): string[] {
  if (!Array.isArray(value)) return [`${name} must be a list of bot logins`];
  const problems = value
    .filter((login) => typeof login !== "string" || !BOT_LOGIN.test(login))
    .map(
      (login) =>
        `${name}: "${String(login)}" is not a bot login such as my-app[bot]; add people as collaborators instead`,
    );
  if (new Set(value).size !== value.length) problems.push(`${name} must not repeat a login`);
  return problems;
}
