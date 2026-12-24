// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * An early hint that a mid-task request may be a different task. It compares
 * words and paths, nothing more: it lists what it noticed and decides
 * nothing. The three-way interruption table stays the policy.
 */
import { matches } from "./pathrules.ts";

export type DriftResult = "within_scope" | "possible_scope_drift" | "insufficient_context";

export interface TaskScope {
  goal: string;
  criteria: string[];
  /** Patterns or paths: the approved scope if there is one, else the files changed so far. */
  files: string[];
}

export interface ScopeRequest {
  text: string;
  /** The files the agent expects to touch for it. */
  files: string[];
}

export interface DriftSignal {
  kind:
    | "new-area"
    | "outside-approved-files"
    | "new-subsystem"
    | "separate-work-wording"
    | "replaces-outcome"
    | "large-change"
    | "no-shared-terms";
  /** A strong signal is enough on its own; a weak one needs company. */
  strength: "strong" | "weak";
  detail: string;
}

export interface DriftReport {
  result: DriftResult;
  signals: DriftSignal[];
  /** What was missing for a comparison. */
  missing: string[];
  next: string;
}

/** Words that name a part of a system. Grouped, so that synonyms are not "new". */
const SUBSYSTEMS: Record<string, string[]> = {
  authentication:
    "auth authentication login signin sign-in oauth sso passkey password session".split(" "),
  billing: "billing invoice invoices payment payments checkout subscription pricing".split(" "),
  database: "database migration schema sql postgres sqlite orm".split(" "),
  notifications: "notification notifications email emails sms push webhook webhooks".split(" "),
  analytics: "analytics telemetry tracking metrics dashboard".split(" "),
  logging: "logging logger logs sentry".split(" "),
  theming: "theme themes theming dark-mode darkmode palette".split(" "),
  localization: "i18n l10n localization translation translations locale".split(" "),
  search: "search indexing autocomplete".split(" "),
  deployment: "deploy deployment docker kubernetes terraform infrastructure".split(" "),
  ci: "ci workflow workflows pipeline actions".split(" "),
  caching: "cache caching redis".split(" "),
  permissions: "permission permissions role roles rbac admin".split(" "),
  documentation: "docs documentation readme wiki".split(" "),
};

const SEPARATE =
  /\b(while (you|we)('| a)?re (there|at it)|unrelated|another (bug|issue|problem|feature|thing)|other (bug|issue|problem)|separately|by the way|btw|(new|different) (feature|project|page|service|tool))\b/i;
const REPLACES =
  /\b(instead of (a|an|the|using|building|doing|passwords?|\w+ing)\b|forget (that|this|about)|scrap (that|this|it)|start over|actually,? (make|do|build|use) (it|this|that)?)/i;
const LARGE =
  /\b(rewrite|re-?architect|overhaul|migrate|port (it|this|everything)|refactor (the |this )?(whole|entire|all)|everywhere|across the (whole |entire )?(app|codebase|repo|repository|project)|every (page|screen|file|component|module))\b/i;

const STOP = new Set(
  "about above after again also and any are because been before being below between both but can could did does doing done down each few for from had has have having here how into its just like make more most need nor not now off once only other our out over own please same should some such than that the their them then there these they this those through too under until use user users very want was way were what when where which while who why will with would you your add new use when shows show".split(
    " ",
  ),
);

function words(text: string): string[] {
  return (
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}][\p{L}\p{N}-]*/gu) ?? []
  );
}

/** Content words, crudely without endings, so that "refreshes" meets "refresh". */
function terms(text: string): Set<string> {
  return new Set(
    words(text)
      .flatMap((word) => [word, ...word.split("-")])
      .filter((word) => word.length > 2 && !STOP.has(word))
      .map((word) => word.replace(/(ing|ed|es|s)$/, "")),
  );
}

function subsystems(text: string): Set<string> {
  const flat = words(text.replace(/dark mode/gi, "dark-mode").replace(/sign in/gi, "sign-in"));
  return new Set(
    Object.entries(SUBSYSTEMS)
      .filter(([, names]) => names.some((name) => flat.includes(name)))
      .map(([subsystem]) => subsystem),
  );
}

/** Tests, docs and types follow the code they belong to, so they are no area of their own. */
const COMPANION = new Set(["test", "tests", "__tests__", "spec", "docs", "types"]);

/** `src/auth/x.ts` → `src/auth`; a file directly in `src` → `src`; `README.md` → "". */
function area(path: string): string {
  const parts = path.split("/").slice(0, -1);
  return parts
    .filter((part) => !part.includes("*"))
    .slice(0, 2)
    .join("/");
}

const mentions = (text: string, name: string) => {
  const found = terms(text);
  return [...terms(name)].some((term) => found.has(term));
};

export function scopeDrift(task: TaskScope, request: ScopeRequest, approved: boolean): DriftReport {
  const missing: string[] = [];
  if (task.goal.trim() === "") missing.push("the issue's goal");
  if (task.criteria.length === 0) missing.push("the acceptance criteria");
  if (terms(request.text).size === 0) missing.push("what the user asked for");
  if (missing.length > 0)
    return {
      ...{ result: "insufficient_context", signals: [], missing },
      next: "Read the issue again or ask the user; do not guess that it fits.",
    };

  const signals: DriftSignal[] = [];
  const add = (kind: DriftSignal["kind"], strength: DriftSignal["strength"], detail: string) =>
    signals.push({ kind, strength, detail });
  const taskText = [task.goal, ...task.criteria].join("\n");

  if (task.files.length > 0) {
    if (approved) {
      const outside = request.files.filter(
        (file) => !task.files.some((pattern) => matches(pattern, file)),
      );
      if (outside.length > 0) add("outside-approved-files", "strong", outside.join(", "));
    }
    const known = new Set(task.files.map(area));
    const fresh = new Set(
      request.files
        .map(area)
        .filter((dir) => dir !== "" && !known.has(dir))
        .filter((dir) => !COMPANION.has(dir.split("/")[0] ?? ""))
        // A folder that the issue talks about is expected, even if it is still untouched.
        .filter((dir) => !mentions(taskText, dir.split("/").at(-1) ?? "")),
    );
    if (fresh.size > 0) add("new-area", fresh.size > 1 ? "strong" : "weak", [...fresh].join(", "));
  }
  const have = subsystems(`${taskText}\n${task.files.join(" ").replace(/[/.*]/g, " ")}`);
  const added = [...subsystems(request.text)].filter((name) => !have.has(name));
  if (added.length > 0) add("new-subsystem", "strong", added.join(", "));

  const phrase = (pattern: RegExp) => pattern.exec(request.text)?.[0] ?? null;
  const separate = phrase(SEPARATE);
  if (separate) add("separate-work-wording", "strong", `"${separate}"`);
  const large = phrase(LARGE);
  if (large) add("large-change", "strong", `"${large}"`);
  const replaces = phrase(REPLACES);
  if (replaces) add("replaces-outcome", "weak", `"${replaces}"`);
  const shared = [...terms(request.text)].some((term) => terms(taskText).has(term));
  if (!shared) add("no-shared-terms", "weak", "the request shares no word with the issue");

  const drift = signals.some((signal) => signal.strength === "strong") || signals.length > 1;
  return {
    result: drift ? "possible_scope_drift" : "within_scope",
    ...{ signals, missing },
    next: drift
      ? "Tell the user what does not match, and ask: change this issue, or open a separate one?"
      : "No sign of another task. Still classify it with the interruption table.",
  };
}

/** Goal and criteria from an issue body in cutwater's format. */
export function taskFromIssue(body: string): Pick<TaskScope, "goal" | "criteria"> {
  const sections = new Map<string, string>();
  let name = "";
  for (const line of body.split(/\r?\n/)) {
    const heading = /^#{2,3} +(.+?) *#*$/.exec(line);
    if (heading) name = (heading[1] ?? "").toLowerCase();
    else sections.set(name, `${sections.get(name) ?? ""}${line}\n`);
  }
  const pick = (...names: string[]) =>
    names.map((key) => sections.get(key)?.trim() ?? "").find((text) => text !== "") ?? "";
  return {
    goal: pick("goal", "problem", "expected behavior", "summary"),
    criteria: pick("acceptance criteria", "expected behavior")
      .split("\n")
      .map((line) => line.replace(/^\s*[-*] (\[[ xX]\] )?/, "").trim())
      .filter((line) => line !== ""),
  };
}
