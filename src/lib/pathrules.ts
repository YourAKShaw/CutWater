// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * The path grammar of the scope guard (ADR 0015). Paths are POSIX, relative
 * to the repository and case-sensitive. A pattern is an exact path, with `*`
 * inside one segment or `**` as a whole segment. Nothing else is a pattern.
 */

const MAX_LENGTH = 500;

/** Why a path cannot be judged; null when it is fine. */
export function pathProblem(path: string): string | null {
  if (path === "" || path.length > MAX_LENGTH) return "is empty or too long";
  // U+FFFD appears where a file name was not valid UTF-8, so the real name is unknown.
  if (/[\p{Cc}\p{Cf}\\\uFFFD]/u.test(path))
    return "has control, invisible or undecodable characters";
  if (path.startsWith("/")) return "must be relative to the repository";
  if (path.split("/").some((part) => part === "" || part === "." || part === ".."))
    return "has an empty, . or .. segment";
  return null;
}

export function patternProblem(pattern: string): string | null {
  const problem = pathProblem(pattern);
  if (problem !== null) return problem;
  if (/[?[\]{}!]/.test(pattern)) return "uses a wildcard other than * and **";
  const parts = pattern.split("/");
  if (parts.some((part) => part.includes("**") && part !== "**"))
    return "may use ** only as a whole segment";
  // A leading wildcard would grant the whole repository, or most of it.
  if (parts[0]?.includes("*") === true) return "must start with a fixed name";
  return null;
}

function segmentMatches(pattern: string, segment: string): boolean {
  const pieces = pattern.split("*");
  if (pieces.length === 1) return pattern === segment;
  const first = pieces[0] ?? "";
  const last = pieces.at(-1) ?? "";
  if (segment.length < first.length + last.length) return false;
  if (!segment.startsWith(first) || !segment.endsWith(last)) return false;
  let at = first.length;
  const end = segment.length - last.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = segment.indexOf(piece, at);
    if (found === -1 || found + piece.length > end) return false;
    at = found + piece.length;
  }
  return true;
}

/** `dir/**` matches everything below `dir`, never `dir` itself. */
export function matches(pattern: string, path: string): boolean {
  // Row by row, so that many ** segments cannot make the match exponential.
  const wanted = pattern.split("/");
  const given = path.split("/");
  let reach = given.map(() => false);
  reach.unshift(true);
  for (const part of wanted) {
    const next = reach.map(() => false);
    for (let i = 1; i <= given.length; i++) {
      if (part === "**") next[i] = reach[i - 1] === true || next[i - 1] === true;
      else next[i] = reach[i - 1] === true && segmentMatches(part, given[i - 1] ?? "");
    }
    reach = next;
  }
  return reach[given.length] === true;
}

/** Files that decide what is allowed, or run with rights. A broad pattern never covers them. */
const SENSITIVE: [RegExp, string][] = [
  [/^\.github\//, "GitHub configuration"],
  [/^(docs\/)?codeowners$/, "code ownership"],
  [/(^|\/)\.(claude|codex|cursor|gemini|agents?|claude-plugin)\//, "agent configuration"],
  [/(^|\/)(agents|claude|gemini)\.md$/, "agent instructions"],
  [/^\.(gitmodules|gitattributes|coderabbit\.ya?ml)$/, "repository configuration"],
  [/(^|\/)\.(npmrc|yarnrc|yarnrc\.yml|netrc|pypirc)$/, "package registry credentials"],
  [/(^|\/)\.env(\.|$)/, "environment and secrets"],
  [/^\.(husky|githooks)\//, "git hooks"],
];

/** Compared without case: on some file systems `.GitHub/` is `.github/`. */
export function sensitiveReason(path: string): string | null {
  const lower = path.toLowerCase();
  return SENSITIVE.find(([pattern]) => pattern.test(lower))?.[1] ?? null;
}
