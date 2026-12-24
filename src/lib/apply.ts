// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * Apply a plan. Order: repository creation, files, labels, verification,
 * manifest (last, and only after everything verified; invariant I8).
 *
 * Gating: if the plan has gated entries and the caller passed no approval
 * list at all, nothing is written and the result asks for confirmation
 * (exit 2). With an approval list, approved gated entries are applied and the
 * rest are declined. Before each write the file's current hash is compared
 * with the hash recorded in the plan (compare-and-set). A file that changed
 * is a conflict: it is skipped and reported, and the others still apply.
 * Running the same plan again skips what is already in place.
 */
import { join } from "node:path";
import { gitInfo, repoView } from "./preflight.ts";
import { coderabbitNextSteps } from "./coderabbit.ts";
import type { Answers } from "./answers.ts";
import { validateAnswers } from "./answers.ts";
import { CutwaterError } from "./errors.ts";
import { gh, type ExecContext } from "./exec.ts";
import { identityOf, readText, sha256, writeIfUnchanged, writeTextAtomic } from "./fsutil.ts";
import { applyLabels, desiredLabels, diffLabels, listLabels } from "./labels.ts";
import { buildManifest, readManifest, serializeManifest, type ManifestFile } from "./manifest.ts";
import type { FilePlanEntry, Plan, PlanEntry } from "./plan.ts";
import { MANIFEST_PATH, VERSION } from "../version.ts";

export type EntryResult =
  | "created"
  | "updated"
  | "skipped"
  /** A create or update whose content is already there, as after an interrupted run. */
  | "already-current"
  /** The file changed after planning. It was not written. */
  | "conflict"
  | "declined"
  | "failed"
  | "planned";

export interface EntryOutcome {
  id: string;
  result: EntryResult;
  detail?: string;
  /** Conflicts only: the content hash the plan was made from, null for no file. */
  expected?: string | null;
  /** Conflicts only: the content hash found instead. */
  observed?: string | null;
}

export interface ApplySummary {
  applied: string[];
  alreadyCurrent: string[];
  conflicts: string[];
  unapproved: string[];
  failed: string[];
}

export interface ApplyResult {
  /** "partial": every entry that still matched was applied; the conflicts were not. */
  status: "applied" | "partial" | "no-changes" | "needs-confirmation" | "dry-run" | "failed";
  results: EntryOutcome[];
  summary: ApplySummary;
  manifest: "written" | "unchanged" | "not-written" | "planned";
  pendingConfirmation: string[];
  plannedCommands: string[][];
  changes: number;
  failures: string[];
  /** User actions to show once setup is applied; empty unless an optional tool needs them. */
  nextSteps: string[];
}

export interface ApplyOptions {
  root: string;
  /** Approved gated entry ids, or null when the caller passed none. */
  approved: Set<string> | null;
  now: string;
}

export function validatePlan(value: unknown): Plan {
  if (value === null || typeof value !== "object")
    throw new CutwaterError("VALIDATION", "plan must be a JSON object");
  const plan = value as Plan;
  if (plan.planVersion !== 1 || !Array.isArray(plan.entries)) {
    throw new CutwaterError(
      "VALIDATION",
      "not a cutwater plan (planVersion 1 with entries expected)",
    );
  }
  validateAnswers(plan.answers);
  for (const entry of plan.entries) {
    if (
      entry.kind === "file" &&
      (entry.path.startsWith("/") || entry.path.split("/").includes(".."))
    ) {
      throw new CutwaterError("VALIDATION", `plan entry ${entry.id} points outside the repository`);
    }
  }
  return plan;
}

function summarize(results: EntryOutcome[]): ApplySummary {
  const ids = (...wanted: EntryResult[]) =>
    results.filter((item) => wanted.includes(item.result)).map((item) => item.id);
  return {
    applied: ids("created", "updated"),
    alreadyCurrent: ids("skipped", "already-current"),
    conflicts: ids("conflict"),
    unapproved: ids("declined"),
    failed: ids("failed"),
  };
}

function needsApproval(entry: PlanEntry): boolean {
  return entry.gated && entry.action !== "skip";
}

export async function applyPlan(
  ctx: ExecContext,
  plan: Plan,
  opts: ApplyOptions,
): Promise<ApplyResult> {
  const result = await applyEntries(ctx, plan, opts);
  result.summary = summarize(result.results);
  return result;
}

async function applyEntries(
  ctx: ExecContext,
  plan: Plan,
  opts: ApplyOptions,
): Promise<ApplyResult> {
  const answers: Answers = plan.answers;
  const result: ApplyResult = {
    status: "applied",
    results: [],
    summary: summarize([]),
    manifest: "not-written",
    pendingConfirmation: [],
    plannedCommands: [],
    changes: 0,
    failures: [],
    nextSteps: [],
  };
  const gated = plan.entries.filter(needsApproval).map((entry) => entry.id);
  if (opts.approved === null && gated.length > 0) {
    result.status = "needs-confirmation";
    result.pendingConfirmation = gated;
    return result;
  }
  const approved = opts.approved ?? new Set<string>();
  const approve = (entry: PlanEntry) => !needsApproval(entry) || approved.has(entry.id);
  const repo = answers.repo;
  ctx.repo = repo;
  let repoAvailable = !plan.entries.some((entry) => entry.kind === "repo-create");

  for (const entry of plan.entries) {
    if (entry.kind === "repo-create") {
      if (!approve(entry)) {
        result.results.push({ id: entry.id, result: "declined" });
        continue;
      }
      // A retry after an interrupted run finds its own repository already there.
      if ((await gitInfo(ctx)).originRepo === repo && (await repoView(ctx, repo)) !== null) {
        repoAvailable = true;
        result.results.push({ id: entry.id, result: "already-current" });
        continue;
      }
      await gh(ctx, entry.command.slice(1));
      repoAvailable = !ctx.dryRun;
      result.results.push({ id: entry.id, result: ctx.dryRun ? "planned" : "created" });
      result.changes++;
    } else if (entry.kind === "file") {
      result.results.push(applyFile(ctx, entry, opts.root, approve(entry), result));
    }
  }

  const labelsEntry = plan.entries.find((entry) => entry.kind === "labels");
  let verifiedLabels: string[] = [];
  if (labelsEntry && labelsEntry.kind === "labels") {
    if (!repoAvailable && !ctx.dryRun) {
      result.results.push({ id: "labels", result: "skipped", detail: "no GitHub repository" });
    } else if (labelsEntry.labels.length === 0) {
      result.results.push({ id: "labels", result: "skipped" });
    } else {
      try {
        await applyLabels(ctx, repo, labelsEntry.labels);
        result.results.push({
          id: "labels",
          result: ctx.dryRun ? "planned" : "updated",
          detail: `${labelsEntry.labels.length} labels`,
        });
        result.changes++;
      } catch (error) {
        result.failures.push(`labels: ${(error as Error).message}`);
        result.results.push({ id: "labels", result: "failed", detail: (error as Error).message });
      }
    }
    if (!ctx.dryRun && repoAvailable && result.failures.length === 0) {
      const diff = diffLabels(desiredLabels(answers.emojiLabels), await listLabels(ctx, repo));
      if (diff.create.length + diff.update.length > 0) {
        result.failures.push(
          `labels not verified: ${[...diff.create, ...diff.update].map((label) => label.name).join(", ")}`,
        );
      }
      verifiedLabels = diff.ok.map((label) => label.name);
    }
  }

  // Verification: every file cutwater claims must match its rendered hash.
  const recorded: Record<string, ManifestFile> = {};
  for (const entry of plan.entries) {
    if (entry.kind !== "file") continue;
    const outcome = result.results.find((item) => item.id === entry.id)?.result;
    if (outcome === "failed" || outcome === "declined" || outcome === "conflict") continue;
    if (entry.action === "skip" && entry.reason !== "identical") continue;
    if (ctx.dryRun) {
      recorded[entry.path] = { template: entry.template, sha256: entry.newSha256 };
      continue;
    }
    const onDisk = readText(join(opts.root, entry.path));
    if (onDisk === null || sha256(onDisk) !== entry.newSha256) {
      result.failures.push(`${entry.path} did not verify after writing`);
      continue;
    }
    recorded[entry.path] = { template: entry.template, sha256: entry.newSha256 };
  }

  if (ctx.dryRun) {
    result.plannedCommands = ctx.planned.map((call) => [call.cmd, ...call.args]);
    result.status = "dry-run";
    result.manifest = "planned";
    return result;
  }
  // The manifest describes a completed plan, so a partial one does not touch it.
  if (result.failures.length > 0) {
    result.status = "failed";
    return result;
  }
  if (result.results.some((item) => item.result === "conflict")) {
    result.status = "partial";
    return result;
  }

  const previous = readManifest(opts.root).manifest;
  const { manifest, changed } = buildManifest({
    previous,
    answers,
    skillVersion: VERSION,
    files: recorded,
    labels: verifiedLabels,
    now: opts.now,
  });
  if (changed) {
    writeTextAtomic(join(opts.root, MANIFEST_PATH), serializeManifest(manifest));
    result.manifest = "written";
    result.changes++;
  } else {
    result.manifest = "unchanged";
  }
  if (result.changes === 0) result.status = "no-changes";
  result.nextSteps = coderabbitNextSteps(answers);
  return result;
}

function applyFile(
  ctx: ExecContext,
  entry: FilePlanEntry,
  root: string,
  approved: boolean,
  result: ApplyResult,
): EntryOutcome {
  if (entry.action === "skip") return { id: entry.id, result: "skipped", detail: entry.reason };
  // Approval comes first: a file nobody approved is never reported as anything else.
  if (!approved) return { id: entry.id, result: "declined" };
  const abs = join(root, entry.path);
  const conflict = (observed: string | null): EntryOutcome => ({
    id: entry.id,
    result: "conflict",
    detail: "changed on disk since the plan was made and was not written; run plan again",
    expected: entry.expectedSha256,
    observed,
  });
  try {
    const current = identityOf(abs);
    if (current === entry.newSha256) return { id: entry.id, result: "already-current" };
    if (current !== entry.expectedSha256) return conflict(current);
    if (ctx.dryRun) return { id: entry.id, result: "planned" };
    const written = writeIfUnchanged(abs, entry.content, entry.expectedSha256);
    if (written !== true) return conflict(written.observed);
  } catch (error) {
    // One unwritable file must not stop the others or hide what was applied.
    const detail = (error as Error).message;
    result.failures.push(`${entry.path}: ${detail}`);
    return { id: entry.id, result: "failed", detail };
  }
  result.changes++;
  return { id: entry.id, result: entry.action === "create" ? "created" : "updated" };
}
