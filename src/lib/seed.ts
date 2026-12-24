// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * The first backlog: one approved batch of real issues, each put on the
 * board. Drafting is the agent's job; this module makes the batch safe:
 *
 * - every issue is checked before the first one is created;
 * - the batch is one confirmation gate;
 * - each issue has a stable intent key (`seed/<key>`), so an interrupted
 *   batch resumes and an issue is never created twice (ADR 0011).
 */
import { issueKindFor, renderIssueBody, type IssueBodyInput } from "./body.ts";
import { CutwaterError } from "./errors.ts";
import type { ExecContext } from "./exec.ts";
import { ensureRequest, type IntentOutcome } from "./intent.ts";
import { prepareIssue, type PreparedIssue } from "./issue.ts";
import type { Manifest } from "./manifest.ts";
import { syncProject } from "./sync.ts";

/** Up to seven goals and the setup issue: small enough to review in one round. */
export const MAX_GOALS = 7;
export const SETUP_KEY = "setup";

export interface Seed {
  /** Stable name for this goal; it must not change between runs. */
  key: string;
  type: string;
  priority: string;
  title: string;
  body: IssueBodyInput;
  milestone?: string;
}

export interface SeedResult {
  key: string;
  title: string;
  outcome: IntentOutcome;
  /** Why the board was not updated; null when it was. */
  board: string | null;
}

export function validateSeeds(value: unknown): Seed[] {
  const seeds = (value as { seeds?: unknown } | null)?.seeds;
  if (!Array.isArray(seeds))
    throw new CutwaterError("VALIDATION", 'the seed file must be {"seeds": [...]}');
  const problems: string[] = [];
  const keys = new Set<string>();
  for (const [index, seed] of (seeds as Partial<Seed>[]).entries()) {
    const at = `seeds[${index}]`;
    if (typeof seed.key !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(seed.key))
      problems.push(`${at}.key must be lower-case kebab-case`);
    else if (keys.has(seed.key)) problems.push(`${at}.key "${seed.key}" is used twice`);
    else keys.add(seed.key);
    for (const field of ["type", "priority", "title"] as const)
      if (typeof seed[field] !== "string") problems.push(`${at}.${field} is required`);
    if (typeof seed.body?.sections !== "object")
      problems.push(`${at}.body must be {"sections": {...}}, as for \`body issue\``);
    if (seed.key === SETUP_KEY && seed.type !== "chore")
      problems.push(`${at}: the setup issue has type chore`);
  }
  if (!keys.has(SETUP_KEY)) problems.push(`one seed must have the key "${SETUP_KEY}"`);
  if (seeds.length > MAX_GOALS + 1)
    problems.push(`at most ${MAX_GOALS} goals and the setup issue; keep the rest for later`);
  if (problems.length > 0)
    throw new CutwaterError("VALIDATION", `Seed file is invalid: ${problems.join("; ")}`);
  // The setup issue comes first, so its number is known even if a later one fails.
  return (seeds as Seed[]).sort(
    (a, b) => Number(b.key === SETUP_KEY) - Number(a.key === SETUP_KEY),
  );
}

/** Check every seed against the live repository. Nothing is written. */
export async function prepareSeeds(
  ctx: ExecContext,
  repo: string,
  seeds: Seed[],
  assignee: string | null,
): Promise<{ seed: Seed; issue: PreparedIssue }[]> {
  const ready: { seed: Seed; issue: PreparedIssue }[] = [];
  for (const seed of seeds) {
    try {
      const issue = await prepareIssue(ctx, repo, {
        ...{ type: seed.type, priority: seed.priority, title: seed.title },
        body: renderIssueBody(issueKindFor(seed.type), seed.body),
        milestone: seed.milestone ?? null,
        ...{ area: null, kind: null, assignee },
        // Setup is under way; the goals have not started, so the board says Todo.
        status: seed.key === SETUP_KEY ? "in-progress" : "none",
      });
      ready.push({ seed, issue });
    } catch (error) {
      if (!(error instanceof CutwaterError)) throw error;
      throw new CutwaterError(
        error.code,
        `Seed "${seed.key}": ${error.message}`,
        error.details,
        error.remediation,
      );
    }
  }
  return ready;
}

/** Create the approved batch in order. Stops at the first issue whose outcome is unclear. */
export async function createSeeds(
  ctx: ExecContext,
  dir: string,
  repo: string,
  manifest: Manifest,
  ready: { seed: Seed; issue: PreparedIssue }[],
  opts: { actor: string; now: string },
): Promise<{ results: SeedResult[]; complete: boolean }> {
  const results: SeedResult[] = [];
  for (const { seed, issue } of ready) {
    const outcome = await ensureRequest(ctx, dir, repo, issue, {
      ...{ actor: opts.actor, now: opts.now },
      ...{ key: `seed/${seed.key}`, forceNew: false },
    });
    const result: SeedResult = { key: seed.key, title: issue.title, outcome, board: null };
    results.push(result);
    if (outcome.status === "unknown" || outcome.status === "conflict")
      return { results, complete: false };
    if (outcome.issue === null) continue;
    const sync = await syncProject(ctx, repo, manifest, {
      ...{ number: outcome.issue.number, kind: "issue", labelChanged: false },
    });
    if (sync.status === "skipped") result.board = `${sync.reason} — fix: ${sync.fix}`;
  }
  return { results, complete: !ctx.dryRun };
}
