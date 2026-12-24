// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * The one way cutwater creates issues. It refuses incomplete metadata, so a
 * type, a priority and a milestone never depend on an agent's memory (#42).
 */
import { COMMIT_TYPES } from "./commitlint.ts";
import { CutwaterError } from "./errors.ts";
import { gh, ghJson, type ExecContext } from "./exec.ts";
import { listLabels } from "./labels.ts";
import { scanSecrets } from "./secrets.ts";
import { lintTitle, type Tracker } from "./title.ts";

export const PRIORITIES = ["p0", "p1", "p2", "p3"] as const;
export const ISSUE_STATUSES = ["in-progress", "blocked", "none"] as const;

export interface IssueRequest {
  type: string | null;
  priority: string | null;
  title: string;
  body: string;
  /** Milestone title or number; null uses the single open one. */
  milestone: string | null;
  area: string | null;
  kind: string | null;
  status: string;
  /** Login to assign, or null for nobody. */
  assignee: string | null;
  /** The repository's recorded tracker, for the ticket in the title. */
  tracker?: Tracker | undefined;
  trackerKey?: string | undefined;
}

export interface Milestone {
  number: number;
  title: string;
}

/** Everything the create call sends, checked against the live repository. */
export interface PreparedIssue {
  title: string;
  body: string;
  labels: string[];
  milestone: Milestone | null;
  assignee: string | null;
  notes: string[];
}

export interface CreatedIssue {
  number: number;
  nodeId: string;
  url: string;
}

const invalid = (message: string, fix: string) =>
  new CutwaterError("VALIDATION", message, undefined, fix);

export async function openMilestones(ctx: ExecContext, repo: string): Promise<Milestone[]> {
  const rows = await ghJson<Milestone[]>(ctx, [
    "api",
    `repos/${repo}/milestones?state=open&per_page=100`,
  ]);
  return rows.map(({ number, title }) => ({ number, title }));
}

/** The repository's own name for a standard label; emoji labels carry a prefix. */
export function findLabel(names: readonly string[], base: string): string | null {
  const wanted = base.toLowerCase();
  return (
    names.find((name) => name.toLowerCase() === wanted) ??
    names.find((name) => name.toLowerCase().endsWith(` ${wanted}`)) ??
    null
  );
}

function pickMilestone(open: Milestone[], wanted: string | null, notes: string[]) {
  const list = open.map((m) => `"${m.title}"`).join(", ");
  if (wanted !== null) {
    const found = open.find((m) => m.title === wanted || String(m.number) === wanted);
    if (!found)
      throw invalid(
        `No open milestone "${wanted}".`,
        open.length === 0 ? "Create it first, or drop --milestone." : `Use one of: ${list}.`,
      );
    return found;
  }
  if (open.length > 1)
    throw invalid(
      `${open.length} milestones are open, so --milestone is required.`,
      `Pass --milestone with one of: ${list}.`,
    );
  const only = open[0] ?? null;
  notes.push(
    only === null
      ? "No milestone is open, so the issue has none."
      : `Milestone defaulted to the only open one, "${only.title}".`,
  );
  return only;
}

/** Validate a request without writing anything. Throws on the first gap. */
export async function prepareIssue(
  ctx: ExecContext,
  repo: string,
  request: IssueRequest,
): Promise<PreparedIssue> {
  const { type, priority } = request;
  if (type === null || !(COMMIT_TYPES as readonly string[]).includes(type))
    throw invalid(
      type === null ? "--type is required." : `Unknown type "${type}".`,
      `Pass --type with one of: ${COMMIT_TYPES.join(", ")}.`,
    );
  if (priority === null || !(PRIORITIES as readonly string[]).includes(priority))
    throw invalid(
      priority === null ? "--priority is required." : `Unknown priority "${priority}".`,
      "Pass --priority p0|p1|p2|p3 (p0 is the most urgent); ask the user if unsure.",
    );
  if (!(ISSUE_STATUSES as readonly string[]).includes(request.status))
    throw invalid(
      `Unknown status "${request.status}".`,
      `Pass --status with one of: ${ISSUE_STATUSES.join(", ")}.`,
    );
  const lint = lintTitle(request.title, {
    labelType: type,
    ...(request.tracker === undefined ? {} : { tracker: request.tracker }),
    trackerKey: request.trackerKey ?? null,
  });
  if (!lint.valid)
    throw invalid(
      `The title breaks the convention: ${lint.errors.map((e) => e.message).join(" ")}`,
      "Use `<gitmoji> <type>(<scope>): <summary>`; check it with `lint-title`.",
    );
  if (request.body.trim() === "")
    throw invalid("The body is empty.", "Build it with `body issue --type T --data FILE`.");
  const secrets = scanSecrets(`${request.title}\n${request.body}`);
  if (secrets.length > 0)
    throw new CutwaterError(
      "SECRET",
      `Possible secrets in the issue: ${secrets.map((s) => s.rule).join(", ")}`,
    );

  const names = (await listLabels(ctx, repo)).map((label) => label.name);
  const wanted = [`type: ${type}`, `priority: ${priority}`];
  if (request.status !== "none") wanted.push(`status: ${request.status}`);
  if (request.area !== null) wanted.push(`area: ${request.area}`);
  if (request.kind !== null) wanted.push(`kind: ${request.kind}`);
  const labels = wanted.map((base) => {
    const name = findLabel(names, base);
    if (name !== null) return name;
    const family = base.split(":")[0] ?? "";
    const known = names.filter((n) => n.includes(`${family}: `));
    throw invalid(
      `The repository has no label "${base}".`,
      family === "area" || family === "kind"
        ? known.length > 0
          ? `Use one of: ${known.join(", ")}; or ask the user before adding a label.`
          : `No "${family}:" labels exist; drop --${family}, or ask the user before adding one.`
        : "Run `labels sync` to restore the standard labels.",
    );
  });
  const notes: string[] = [];
  const milestone = pickMilestone(await openMilestones(ctx, repo), request.milestone, notes);
  if (request.assignee === null) notes.push("Nobody is assigned.");
  return {
    title: request.title,
    body: request.body,
    labels,
    milestone,
    assignee: request.assignee,
    notes,
  };
}

/** Sends the create once. It is not replay-safe, so an unclear failure is never resent. */
export async function createIssue(
  ctx: ExecContext,
  repo: string,
  issue: PreparedIssue,
): Promise<CreatedIssue | null> {
  const result = await gh(
    ctx,
    ["api", "--method", "POST", `repos/${repo}/issues`, "--input", "-"],
    {
      input: JSON.stringify({
        title: issue.title,
        body: issue.body,
        labels: issue.labels,
        ...(issue.milestone === null ? {} : { milestone: issue.milestone.number }),
        ...(issue.assignee === null ? {} : { assignees: [issue.assignee] }),
      }),
    },
  );
  if (ctx.dryRun) return null;
  return parseCreated(result.stdout);
}

export function parseCreated(stdout: string): CreatedIssue {
  let row: { number?: unknown; node_id?: unknown; html_url?: unknown };
  try {
    row = JSON.parse(stdout) as typeof row;
  } catch {
    row = {};
  }
  if (
    typeof row.number !== "number" ||
    typeof row.node_id !== "string" ||
    typeof row.html_url !== "string"
  )
    throw new CutwaterError(
      "REMOTE",
      "GitHub's answer to the issue create was unreadable. It may have succeeded; check before running it again",
      { unknownOutcome: true },
    );
  return { number: row.number, nodeId: row.node_id, url: row.html_url };
}

export interface IncompleteIssue {
  number: number;
  missing: ("type" | "priority" | "milestone")[];
}

/** Which of the required fields an open issue lacks. A milestone counts only when one is open. */
export function missingMetadata(
  issue: { labels: string[]; milestone: string | null },
  milestonesOpen: boolean,
): IncompleteIssue["missing"] {
  const has = (family: string) => issue.labels.some((l) => new RegExp(`(^| )${family}: `).test(l));
  const missing: IncompleteIssue["missing"] = [];
  if (!has("type")) missing.push("type");
  if (!has("priority")) missing.push("priority");
  if (milestonesOpen && issue.milestone === null) missing.push("milestone");
  return missing;
}
