// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * One-way projection of labels onto the board (ADR 0010, decision 2). Labels
 * are the truth and the board follows, but a board value that a person set is
 * never overwritten on the quiet: it is reported as drift unless the caller
 * says that the label changed in this step.
 *
 * Every problem ends in a `skipped` result. The task loop never stops here.
 */
import { CutwaterError } from "./errors.ts";
import { gh, ghJson, graphql, type ExecContext } from "./exec.ts";
import type { Manifest, ManifestProject, PRIORITY_OPTIONS, STATUS_OPTIONS } from "./manifest.ts";
import { FIELD_SPECS } from "./project.ts";

export type StatusKey = (typeof STATUS_OPTIONS)[number];
export type PriorityKey = (typeof PRIORITY_OPTIONS)[number];

const hasLabel = (labels: string[], name: string) =>
  labels.some((label) => label === name || label.endsWith(` ${name}`));

/** The single source of the label → Status mapping. */
export function statusFor(
  item: { closed: boolean; labels: string[] },
  whenUnlabelled: StatusKey = "todo",
): StatusKey {
  if (item.closed) return "done";
  if (hasLabel(item.labels, "status: blocked")) return "blocked";
  if (hasLabel(item.labels, "status: needs-review")) return "inReview";
  if (hasLabel(item.labels, "status: in-progress")) return "inProgress";
  return whenUnlabelled;
}

/** `priority: pN` → PN. No label, or two different ones, means no guess. */
export function priorityFor(labels: string[]): PriorityKey | null {
  const found = (["p0", "p1", "p2", "p3"] as const).filter((p) =>
    hasLabel(labels, `priority: ${p}`),
  );
  return found.length === 1 ? (found[0] ?? null) : null;
}

export interface BoardValue {
  optionId: string;
  name: string;
  field: { id: string };
}

export interface BoardItem {
  id: string;
  project: { id: string };
  fieldValues: { nodes: Partial<BoardValue>[] };
}

interface ThreadItem {
  __typename: "Issue" | "PullRequest";
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft?: boolean;
  labels: { nodes: { name: string }[] };
  projectItems: { nodes: BoardItem[] };
  closingIssuesReferences?: { nodes: { number: number; repository: { nameWithOwner: string } }[] };
}

/** The value an item has in one field of this board, or null when it is empty. */
export function valueOf(item: BoardItem, fieldId: string): { id: string; name: string } | null {
  const value = item.fieldValues.nodes.find((node) => node.field?.id === fieldId);
  return value?.optionId === undefined ? null : { id: value.optionId, name: value.name ?? "" };
}

export interface FieldOutcome {
  field: "Status" | "Priority";
  result: "set" | "unchanged" | "drift" | "no-option" | "planned";
  from: string | null;
  to: string;
}

export interface SyncedItem {
  number: number;
  kind: "issue" | "pr";
  added: boolean;
  fields: FieldOutcome[];
}

export interface SyncResult {
  status: "synced" | "unchanged" | "drift" | "skipped";
  items: SyncedItem[];
  reason: string | null;
  fix: string | null;
}

const skipped = (reason: string, fix: string): SyncResult => ({
  ...{ status: "skipped", items: [], reason, fix },
});

export interface SyncOptions {
  number: number;
  kind: "issue" | "pr";
  /** The caller just changed the label, so the board follows even over another value. */
  labelChanged: boolean;
}

export async function syncProject(
  ctx: ExecContext,
  repo: string,
  manifest: Manifest | null,
  opts: SyncOptions,
): Promise<SyncResult> {
  const project = manifest?.project;
  if (project === undefined)
    return skipped(
      "this repository has no recorded Project",
      manifest?.choices.project?.enabled === true
        ? "run `cw plan`, then `cw project ensure`"
        : "nothing to do: Projects are off",
    );
  try {
    await verifyBoard(ctx, project);
    const thread = await readThreadItem(ctx, repo, opts.number);
    if ((thread.__typename === "PullRequest") !== (opts.kind === "pr"))
      return skipped(
        `#${opts.number} is not ${opts.kind === "pr" ? "a PR" : "an issue"}`,
        "check the number",
      );

    const targets: ThreadItem[] = [];
    if (opts.kind === "issue" || manifest?.choices.project?.items === "issues+prs")
      targets.push(thread);
    // One card per task: a PR moves the cards of the issues it closes.
    for (const ref of thread.closingIssuesReferences?.nodes ?? [])
      if (ref.repository.nameWithOwner.toLowerCase() === repo.toLowerCase())
        targets.push(await readThreadItem(ctx, repo, ref.number));
    if (targets.length === 0)
      return skipped(
        `PR #${opts.number} closes no issue of this repository`,
        "run `cw project sync --issue <n>`",
      );

    const items: SyncedItem[] = [];
    for (const target of targets) items.push(await syncItem(ctx, project, target, opts));
    const results = items.flatMap((item) => item.fields.map((field) => field.result));
    const drift = results.includes("drift");
    return {
      status: drift
        ? "drift"
        : items.some((item) => item.added) || results.some((r) => r === "set" || r === "planned")
          ? "synced"
          : "unchanged",
      items,
      reason: drift ? "someone moved the card on the board; it was left as it is" : null,
      fix: drift
        ? "ask the user: change the label to match the board, or re-run with --label-changed to move the card"
        : null,
    };
  } catch (error) {
    if (!(error instanceof CutwaterError)) throw error;
    return skipped(
      error.message,
      error.code === "NOT_FOUND" || error.code === "CONFLICT"
        ? "run `cw audit`"
        : error.remediation,
    );
  }
}

/** The recorded board must still be the owner's; only then may its items be edited. */
async function verifyBoard(ctx: ExecContext, project: ManifestProject): Promise<void> {
  const view = await ghJson<{ id: string; closed: boolean }>(ctx, [
    ...["project", "view", String(project.number), "--owner", project.owner, "--format", "json"],
  ]);
  if (view.id !== project.id || view.closed)
    throw new CutwaterError(
      "CONFLICT",
      `Project #${project.number} is ${view.closed ? "closed" : "not the recorded board"}`,
    );
  ctx.projectIds.add(project.id);
}

async function readThreadItem(ctx: ExecContext, repo: string, number: number): Promise<ThreadItem> {
  const [owner, name] = repo.split("/");
  const data = await graphql<{ repository: { issueOrPullRequest: ThreadItem | null } | null }>(
    ctx,
    "threadItem",
    { owner, name, number },
  );
  const thread = data?.repository?.issueOrPullRequest;
  if (!thread) throw new CutwaterError("VALIDATION", `#${number} does not exist in ${repo}`);
  return thread;
}

async function syncItem(
  ctx: ExecContext,
  project: ManifestProject,
  thread: ThreadItem,
  opts: SyncOptions,
): Promise<SyncedItem> {
  const isPr = thread.__typename === "PullRequest";
  const labels = thread.labels.nodes.map((label) => label.name);
  const existing = thread.projectItems.nodes.find((item) => item.project.id === project.id) ?? null;
  let itemId = existing?.id ?? null;
  if (itemId === null) {
    const added = await gh(ctx, [
      ...["project", "item-add", String(project.number), "--owner", project.owner],
      ...["--url", thread.url, "--format", "json"],
    ]);
    itemId = ctx.dryRun ? "<new item>" : (JSON.parse(added.stdout) as { id: string }).id;
  }
  const outcome: SyncedItem = {
    number: thread.number,
    kind: isPr ? "pr" : "issue",
    added: existing === null,
    fields: [],
  };

  const projectField = async (
    field: FieldOutcome["field"],
    stored: { id: string; options: Record<string, string | undefined> } | undefined,
    key: string,
    name: string,
  ) => {
    if (stored === undefined) return;
    const from = existing === null ? null : valueOf(existing, stored.id);
    const target = stored.options[key];
    const add = (result: FieldOutcome["result"]) =>
      outcome.fields.push({ field, result, from: from?.name ?? null, to: name });
    if (target === undefined) return add("no-option");
    if (from?.id === target) return add("unchanged");
    if (from !== null && !opts.labelChanged) return add("drift");
    await gh(ctx, [
      ...["project", "item-edit", "--id", itemId, "--project-id", project.id],
      ...["--field-id", stored.id, "--single-select-option-id", target, "--format", "json"],
    ]);
    add(ctx.dryRun ? "planned" : "set");
  };

  const status = statusFor(
    { closed: thread.state !== "OPEN", labels },
    isPr ? (thread.isDraft === true ? "inProgress" : "inReview") : "todo",
  );
  await projectField("Status", project.fields.status, status, optionName("status", status));
  const priority = priorityFor(labels);
  if (priority !== null)
    await projectField(
      "Priority",
      project.fields.priority,
      priority,
      optionName("priority", priority),
    );
  return outcome;
}

export function optionName(field: "status" | "priority", key: string): string {
  return FIELD_SPECS[field].options.find(([k]) => k === key)?.[1] ?? key;
}
