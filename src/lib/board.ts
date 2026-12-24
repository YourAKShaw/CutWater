// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * The board section of `cw status`: what is on it, and where it disagrees
 * with the labels. Read-only and bounded. Titles were written by anyone who
 * can open an issue, so they go through the same cleaner as every other title.
 */
import { CutwaterError } from "./errors.ts";
import { ghJson, graphql, type ExecContext } from "./exec.ts";
import type { Manifest } from "./manifest.ts";
import { observeBoardId } from "./project.ts";
import { cleanTitle, type InjectionSignal } from "./read.ts";
import { optionName, priorityFor, statusFor, valueOf, type BoardItem } from "./sync.ts";

/** Items read at most: three pages of 100. */
export const MAX_BOARD_ITEMS = 300;
/** Open issues compared with the board at most. */
export const MAX_BOARD_ISSUES = 500;

export interface BoardCard {
  number: number;
  title: string;
  status: string | null;
  priority: string | null;
}

export interface BoardDrift {
  number: number;
  field: "Status" | "Priority" | "card";
  /** What the labels call for. */
  labels: string;
  /** What the board shows; null for an empty field or a missing card. */
  board: string | null;
  fix: string;
}

export interface BoardReport {
  number: number;
  url: string;
  /** Cards per Status, over the items read. */
  counts: Record<string, number>;
  /** Open items of this repository that are assigned to you. */
  mine: BoardCard[];
  drift: BoardDrift[];
  shown: number;
  total: number;
}

interface Content {
  __typename?: "Issue" | "PullRequest" | "DraftIssue";
  number?: number;
  title?: string;
  state?: string;
  repository?: { nameWithOwner: string };
  labels?: { nodes: { name: string }[] };
  assignees?: { nodes: { login: string }[] };
}

type Item = Omit<BoardItem, "project"> & { isArchived: boolean; content: Content | null };

interface Page {
  node: {
    items: {
      totalCount: number;
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: Item[];
    };
  } | null;
}

/** The board, or a one-line reason why the section is missing. Never throws for gh problems. */
export async function boardReport(
  ctx: ExecContext,
  repo: string,
  login: string,
  manifest: Manifest | null,
  signals: InjectionSignal[],
): Promise<{ board: BoardReport | null; note: string | null }> {
  const project = manifest?.project;
  if (project === undefined)
    return {
      board: null,
      note:
        manifest?.choices.project?.enabled === true
          ? "Board: chosen but not set up yet; run `cw plan`, then `cw project ensure`."
          : "Board: Projects are off for this repository.",
    };
  try {
    await observeBoardId(ctx, project);
    const items: Item[] = [];
    let total = 0;
    let after: string | null = null;
    do {
      const page: Page | null = await graphql<Page>(ctx, "boardItems", { id: project.id, after });
      const list: NonNullable<Page["node"]>["items"] | undefined = page?.node?.items;
      if (!list) break;
      total = list.totalCount;
      items.push(...list.nodes);
      after = list.pageInfo.hasNextPage ? list.pageInfo.endCursor : null;
    } while (after !== null && items.length < MAX_BOARD_ITEMS);

    const report: BoardReport = {
      ...{ number: project.number, url: project.url, counts: {}, mine: [], drift: [] },
      ...{ shown: items.length, total },
    };
    const { status, priority } = project.fields;
    const statusOptions: Record<string, string | undefined> = status.options;
    const priorityOptions: Record<string, string | undefined> = priority?.options ?? {};
    const onBoard = new Set<number>();
    for (const item of items) {
      if (item.isArchived) continue;
      const statusValue = valueOf(item, status.id);
      const name = statusValue?.name ?? "No Status";
      report.counts[name] = (report.counts[name] ?? 0) + 1;
      const content = item.content;
      if (
        content?.number === undefined ||
        content.repository?.nameWithOwner.toLowerCase() !== repo.toLowerCase()
      )
        continue;
      const { number } = content;
      onBoard.add(number);
      const labels = (content.labels?.nodes ?? []).map((label) => label.name);
      const priorityValue = priority ? valueOf(item, priority.id) : null;
      const open = content.state === "OPEN";
      const isMine = content.assignees?.nodes.some((user) => user.login === login) ?? false;
      if (open && isMine)
        report.mine.push({
          number,
          title: cleanTitle(content.title ?? "", `#${number} title`, signals),
          status: statusValue?.name ?? null,
          priority: priorityValue?.name ?? null,
        });
      // PR cards take their Status from the PR itself, so only issues can drift from labels.
      if (content.__typename !== "Issue") continue;
      const fix = `cw project sync --issue ${number} --label-changed`;
      const wantStatus = statusFor({ closed: !open, labels });
      const wantStatusId = statusOptions[wantStatus];
      if (wantStatusId !== undefined && statusValue?.id !== wantStatusId)
        report.drift.push({
          ...{ number, field: "Status", labels: optionName("status", wantStatus) },
          ...{ board: statusValue?.name ?? null, fix },
        });
      const wantPriority = priorityFor(labels);
      const wantPriorityId = wantPriority === null ? undefined : priorityOptions[wantPriority];
      if (
        wantPriority !== null &&
        wantPriorityId !== undefined &&
        priorityValue?.id !== wantPriorityId
      )
        report.drift.push({
          ...{ number, field: "Priority", labels: optionName("priority", wantPriority) },
          ...{ board: priorityValue?.name ?? null, fix },
        });
    }
    // Only a board that was read to the end can prove that a card is missing.
    if (after === null) {
      const open = await ghJson<{ number: number; labels?: { name: string }[] }[]>(ctx, [
        ...["issue", "list", "--repo", repo, "--state", "open"],
        ...["--json", "number,labels", "--limit", String(MAX_BOARD_ISSUES)],
      ]);
      for (const issue of open) {
        if (onBoard.has(issue.number)) continue;
        const labels = (issue.labels ?? []).map((label) => label.name);
        report.drift.push({
          ...{ number: issue.number, field: "card", board: null },
          labels: optionName("status", statusFor({ closed: false, labels })),
          fix: `cw project sync --issue ${issue.number}`,
        });
      }
    }
    return { board: report, note: null };
  } catch (error) {
    if (!(error instanceof CutwaterError)) throw error;
    return { board: null, note: `Board: not shown. ${error.message}. ${error.remediation}` };
  }
}

export function formatBoard(board: BoardReport): string[] {
  const counts = Object.entries(board.counts).map(([name, count]) => `${name} ${count}`);
  const lines = [`📋 Board #${board.number}: ${counts.join(" · ") || "empty"} (${board.url})`];
  if (board.shown < board.total)
    lines.push(`  showing first ${board.shown} of ${board.total} cards; missing cards not checked`);
  const groups = new Map<string, BoardCard[]>();
  for (const card of board.mine) {
    const name = card.status ?? "No Status";
    groups.set(name, [...(groups.get(name) ?? []), card]);
  }
  for (const [name, cards] of groups) {
    lines.push(`  ${name}:`);
    for (const card of cards)
      lines.push(`    #${card.number} ${card.title}${card.priority ? ` [${card.priority}]` : ""}`);
  }
  if (board.drift.length > 0) {
    lines.push(
      `⚠️  Board and labels disagree (${board.drift.length}); ask before changing either:`,
    );
    for (const d of board.drift)
      lines.push(
        d.field === "card"
          ? `  #${d.number} has no card — ${d.fix}`
          : `  #${d.number} ${d.field}: labels say ${d.labels}, board says ${d.board ?? "nothing"} — ${d.fix}`,
      );
  }
  return lines;
}
