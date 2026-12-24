// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * Every path that differs from the base: committed, staged, unstaged and
 * untracked. Read-only. What cannot be listed with certainty makes the list
 * incomplete, and an incomplete list never passes a check.
 */
import { git, type ExecContext } from "./exec.ts";

export type Operation = "add" | "modify" | "delete" | "rename" | "copy" | "typechange" | "unknown";
export type PathKind = "regular" | "symlink" | "submodule";

export interface ChangedPath {
  path: string;
  previousPath?: string;
  operation: Operation;
  kind: PathKind;
}

export interface ChangeSet {
  changed: ChangedPath[];
  base: string | null;
  head: string | null;
  /** Why the list may be incomplete; null when it is complete. */
  incomplete: string | null;
}

const OPERATIONS: Record<string, Operation> = {
  A: "add",
  M: "modify",
  D: "delete",
  R: "rename",
  C: "copy",
  T: "typechange",
};

export function kindOf(...modes: string[]): PathKind {
  if (modes.includes("160000")) return "submodule";
  return modes.includes("120000") ? "symlink" : "regular";
}

/** Parse `git diff --raw -z`; throws on anything it does not recognise. */
export function parseRaw(output: string): ChangedPath[] {
  const fields = output.split("\0");
  if (fields.pop() !== "" && output !== "") throw new Error("the diff ended early");
  const changed: ChangedPath[] = [];
  for (let i = 0; i < fields.length;) {
    const meta = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(fields[i++] ?? "");
    if (!meta) throw new Error("the diff has an unknown format");
    const operation = OPERATIONS[meta[3] ?? ""] ?? "unknown";
    const first = fields[i++];
    const second = operation === "rename" || operation === "copy" ? fields[i++] : undefined;
    const path = second ?? first;
    if (path === undefined || first === undefined) throw new Error("the diff ended early");
    changed.push({
      ...{ path, operation, kind: kindOf(meta[1] ?? "", meta[2] ?? "") },
      ...(second === undefined ? {} : { previousPath: first }),
    });
  }
  return changed;
}

export async function localChanges(ctx: ExecContext, defaultBranch: string): Promise<ChangeSet> {
  const line = async (args: string[]) => {
    const result = await git(ctx, args, { allowFailure: true });
    return result.code === 0 ? result.stdout.trim() : null;
  };
  const head = await line(["rev-parse", "--verify", "HEAD"]);
  const base = await line(["merge-base", "HEAD", `refs/remotes/origin/${defaultBranch}`]);
  if (head === null || base === null)
    return {
      ...{ changed: [], base, head },
      incomplete: `no common commit with origin/${defaultBranch}; fetch it (with full history) first`,
    };
  const diff = ["diff", "--raw", "-z", "--no-abbrev", "--no-ext-diff", "--no-textconv"];
  diff.push("--no-color", "--find-renames", "--ignore-submodules=none");
  // The index is read too: a change that is staged and then undone in the file would be committed.
  const outputs = await Promise.all([
    git(ctx, [...diff, base, "--"]),
    git(ctx, [...diff, "--cached", base, "--"]),
  ]);
  const others = await git(ctx, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const all = new Map<string, ChangedPath>();
  try {
    for (const change of outputs.flatMap((output) => parseRaw(output.stdout)))
      all.set(`${change.operation}\0${change.previousPath ?? ""}\0${change.path}`, change);
  } catch (error) {
    return { changed: [], base, head, incomplete: (error as Error).message };
  }
  for (const path of others.stdout.split("\0").filter((entry) => entry !== ""))
    all.set(`add\0\0${path}`, { path, operation: "add", kind: "regular" });
  const changed = [...all.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  return { changed, base, head, incomplete: null };
}
