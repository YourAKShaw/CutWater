// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * The human-only merge guard (ADR 0014): a second ruleset that lets nobody
 * update the default branch except one named person, and that person only
 * through a pull request. GitHub enforces it, whatever the agent runs.
 *
 * The status is judged with the agent's own credential, because only that
 * shows what the agent can do. Anything not proven is never "enforced".
 */
import { CutwaterError } from "./errors.ts";
import { gh, ghJson, storedLogin, type ExecContext } from "./exec.ts";
import type { Manifest, ManifestMergeGuard } from "./manifest.ts";
import { viewerLogin } from "./preflight.ts";
import { readAsset } from "./templates.ts";
import { GUARD_RULESET_NAME } from "../version.ts";

export type GuardState = "enforced" | "advisory" | "drifted" | "unknown" | "unavailable";

export interface BypassActor {
  actor_id?: number | null;
  actor_type: string;
  bypass_mode?: string;
}

export interface GuardRuleset {
  id: number;
  name: string;
  target: string;
  enforcement: string;
  conditions?: { ref_name?: { include?: string[]; exclude?: string[] } };
  rules?: { type: string; parameters?: Record<string, unknown> }[];
  /** GitHub sends this only to accounts that can edit the ruleset. */
  bypass_actors?: BypassActor[];
  current_user_can_bypass?: string;
  updated_at?: string;
}

export interface Principal {
  login: string;
  id: number;
}

export function desiredGuard(human: Principal): Omit<GuardRuleset, "id"> {
  const template = JSON.parse(readAsset("rulesets/human-merge-guard.json")) as GuardRuleset;
  return {
    ...template,
    bypass_actors: [{ actor_type: "User", actor_id: human.id, bypass_mode: "pull_request" }],
  };
}

/** The parts of the guard that differ from what it should be, as short sentences. */
export function guardDiff(current: GuardRuleset, desired: Omit<GuardRuleset, "id">): string[] {
  const diff: string[] = [];
  const compare = (what: string, now: unknown, want: unknown) => {
    const [a, b] = [JSON.stringify(now), JSON.stringify(want)];
    if (a !== b) diff.push(`${what}: ${a ?? "nothing"} → ${b ?? "nothing"}`);
  };
  const refs = (set: Pick<GuardRuleset, "conditions">) => ({
    include: [...(set.conditions?.ref_name?.include ?? [])].sort(),
    exclude: [...(set.conditions?.ref_name?.exclude ?? [])].sort(),
  });
  const rules = (set: Pick<GuardRuleset, "rules">) =>
    (set.rules ?? [])
      .map((rule) => ({
        type: rule.type,
        fetchAndMerge: rule.parameters?.update_allows_fetch_and_merge === true,
      }))
      .sort((a, b) => a.type.localeCompare(b.type));
  const actors = (list: BypassActor[]) =>
    list
      .map(
        (actor) => `${actor.actor_type} ${actor.actor_id ?? ""} (${actor.bypass_mode ?? "always"})`,
      )
      .sort();
  compare("enforcement", current.enforcement, desired.enforcement);
  compare("target", current.target, desired.target);
  compare("branches", refs(current), refs(desired));
  compare("rules", rules(current), rules(desired));
  if (current.bypass_actors !== undefined)
    compare("bypass", actors(current.bypass_actors), actors(desired.bypass_actors ?? []));
  return diff;
}

async function readGuard(ctx: ExecContext, repo: string): Promise<GuardRuleset | null> {
  const list = await ghJson<GuardRuleset[]>(ctx, ["api", `repos/${repo}/rulesets`]);
  const found = list.filter((ruleset) => ruleset.name === GUARD_RULESET_NAME);
  if (found.length > 1)
    throw new CutwaterError(
      "CONFLICT",
      `${found.length} rulesets are named ${GUARD_RULESET_NAME}`,
      undefined,
      "Ask the maintainer to delete the extra ones in Settings → Rules",
    );
  const id = found[0]?.id;
  return id === undefined
    ? null
    : ghJson<GuardRuleset>(ctx, ["api", `repos/${repo}/rulesets/${id}`]);
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export interface GuardPlan {
  human: Principal;
  agent: string;
  branch: string;
  action: "create" | "update" | "none";
  diff: string[];
  desired: Omit<GuardRuleset, "id">;
  current: GuardRuleset | null;
  /** What else protects the branch, and what the user should know first. */
  otherRules: string[];
  notes: string[];
}

/** Read-only. Refuses when the person and the agent are the same account. */
export async function planGuard(
  ctx: ExecContext,
  repo: string,
  opts: { human: string; agent: string; branch: string },
): Promise<GuardPlan> {
  if (same(opts.human, opts.agent))
    throw new CutwaterError(
      "VALIDATION",
      `The agent and the person are both ${opts.agent}, so GitHub cannot tell them apart`,
      undefined,
      "Set up a separate bot first (`cw bot guide`). Another token of the same account does not help",
    );
  const account = await ghJson<{ login: string; id: number; type: string }>(ctx, [
    ...["api", `users/${opts.human}`],
  ]);
  if (account.type !== "User" || !Number.isSafeInteger(account.id))
    throw new CutwaterError("VALIDATION", `${opts.human} is not a person's account`);
  const human = { login: account.login, id: account.id };
  const desired = desiredGuard(human);
  const current = await readGuard(ctx, repo);
  const effective = await ghJson<{ type: string; ruleset_id?: number }[]>(ctx, [
    ...["api", `repos/${repo}/rules/branches/${encodeURIComponent(opts.branch)}`],
  ]);
  const others = effective.filter((rule) => rule.ruleset_id !== current?.id);
  if (others.some((rule) => rule.type === "update"))
    throw new CutwaterError(
      "CONFLICT",
      `Another ruleset already restricts updates of ${opts.branch}; adding this one could lock everybody out`,
      undefined,
      "Review the existing ruleset with the maintainer first",
    );
  const diff = current === null ? [] : guardDiff(current, desired);
  const notes = [
    `After this, only ${human.login} can change ${opts.branch}, and only by merging a pull request. Every other account is refused: other maintainers, deploy bots, GitHub Actions and Dependabot auto-merge.`,
    `To undo it, ${human.login} deletes "${GUARD_RULESET_NAME}" in Settings → Rules → Rulesets.`,
  ];
  if (!others.some((rule) => rule.type === "pull_request"))
    notes.push("No ruleset requires a pull request here yet; `cw ruleset ensure` adds that.");
  return {
    ...{ human, agent: opts.agent, branch: opts.branch, desired, current, diff, notes },
    action: current === null ? "create" : diff.length > 0 ? "update" : "none",
    otherRules: [...new Set(others.map((rule) => rule.type))].sort(),
  };
}

/** Apply an approved plan, then read the ruleset back before anything is recorded. */
export async function ensureGuard(
  ctx: ExecContext,
  repo: string,
  plan: GuardPlan,
): Promise<GuardRuleset | null> {
  if (plan.action !== "none") {
    const path = `repos/${repo}/rulesets${plan.current ? `/${plan.current.id}` : ""}`;
    await gh(ctx, ["api", "--method", plan.current ? "PUT" : "POST", path, "--input", "-"], {
      input: JSON.stringify(plan.desired),
      // A create whose answer was lost may have landed: look by name before sending again.
      ...(plan.current
        ? {}
        : {
            reconcile: async () => {
              const landed = await readGuard(ctx, repo);
              return landed && { code: 0, stdout: JSON.stringify(landed), stderr: "" };
            },
          }),
    });
    if (ctx.dryRun) return null;
  }
  const live = await readGuard(ctx, repo);
  const diff = live === null ? ["the ruleset is missing"] : guardDiff(live, plan.desired);
  if (live === null || diff.length > 0)
    throw new CutwaterError(
      "REMOTE",
      `GitHub did not keep the guard as requested: ${diff.join("; ")}`,
      undefined,
      "Nothing was recorded. Check the ruleset in Settings → Rules",
    );
  return live;
}

export interface GuardStatus {
  state: GuardState;
  reasons: string[];
  /** The account whose view this is. */
  viewer: string | null;
}

/** The verdict, from facts only, so that every combination can be tested. */
export function judgeGuard(
  recorded: ManifestMergeGuard,
  viewer: string,
  live: GuardRuleset | null,
  /** The account of gh's stored login on this machine, which the agent could use. */
  stored: string | null,
): GuardStatus {
  const answer = (state: GuardState, ...reasons: string[]) => ({ state, reasons, viewer });
  if (live === null) return answer("drifted", "the ruleset no longer exists");
  const drift = guardDiff(live, desiredGuard(recorded.human));
  if (live.id !== recorded.rulesetId) drift.push("it is another ruleset than the recorded one");
  if (live.updated_at !== recorded.updatedAt) drift.push("it was edited after it was verified");
  if (drift.length > 0) return answer("drifted", ...drift);
  if (same(viewer, recorded.human.login))
    return answer(
      "advisory",
      `this session is signed in as ${viewer}, the person who may merge; GitHub cannot stop it`,
    );
  if (!same(viewer, recorded.agent))
    return answer(
      "unknown",
      `run this as ${recorded.agent}; ${viewer} proves nothing about the agent`,
    );
  if (live.current_user_can_bypass === undefined)
    return answer("unknown", "GitHub did not say whether the agent can bypass the guard");
  const gaps: string[] = [];
  if (live.current_user_can_bypass !== "never")
    gaps.push(`the agent can bypass the guard (${live.current_user_can_bypass})`);
  if (live.bypass_actors !== undefined)
    gaps.push(
      "the agent can edit rulesets, so it could remove the guard; take away its Administration permission",
    );
  if (stored !== null && same(stored, recorded.human.login))
    gaps.push(
      `gh on this machine is also signed in as ${stored}, so the agent could act as the person who may merge`,
    );
  if (recorded.denial === undefined)
    gaps.push("no refused merge has been recorded yet; see the security reference, Merge guard");
  return gaps.length > 0
    ? answer("advisory", ...gaps)
    : answer("enforced", `GitHub refuses default-branch updates by ${viewer}`);
}

/** Null when the guard was never set up. Problems become a state, never an exception. */
export async function guardStatus(
  ctx: ExecContext,
  repo: string,
  manifest: Manifest | null,
): Promise<GuardStatus | null> {
  const recorded = manifest?.mergeGuard;
  if (recorded === undefined) return null;
  try {
    const viewer = await viewerLogin(ctx);
    return judgeGuard(recorded, viewer, await readGuard(ctx, repo), await storedLogin(ctx));
  } catch (error) {
    if (!(error instanceof CutwaterError)) throw error;
    // Private repositories on a free plan have no rulesets at all.
    const unsupported = /upgrade to github/i.test(JSON.stringify(error.details ?? ""));
    return {
      state: unsupported ? "unavailable" : "unknown",
      reasons: [error.message],
      viewer: null,
    };
  }
}
