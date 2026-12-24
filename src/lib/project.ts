// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * GitHub Projects, planning half (ADR 0010): what the board should look like,
 * what it looks like now, and the entries that lead from one to the other.
 * Read-only.
 *
 * Fields are matched by the id in the manifest first, which survives a rename
 * in the web UI, and by name (ignoring case) when no id is recorded. Existing
 * fields and options are never removed or renamed.
 */
import type { Answers, ProjectAnswers, ProjectField } from "./answers.ts";
import { CutwaterError } from "./errors.ts";
import { ghJson, graphql, type ExecContext } from "./exec.ts";
import type { Manifest, ManifestProject } from "./manifest.ts";
import { linkedProjects } from "./preflight.ts";

export interface FieldSpec {
  key: ProjectField;
  name: string;
  dataType: "SINGLE_SELECT" | "DATE";
  /** Manifest key → option name, in board order. Empty for other data types. */
  options: readonly (readonly [key: string, name: string])[];
}

/** The mapping of ADR 0010, decision 2. The only place option names are written. */
export const FIELD_SPECS: Record<ProjectField, FieldSpec> = {
  status: {
    key: "status",
    name: "Status",
    dataType: "SINGLE_SELECT",
    options: [
      ["todo", "Todo"],
      ["inProgress", "In Progress"],
      ["inReview", "In Review"],
      ["blocked", "Blocked"],
      ["done", "Done"],
    ],
  },
  priority: {
    key: "priority",
    name: "Priority",
    dataType: "SINGLE_SELECT",
    options: [
      ["p0", "P0"],
      ["p1", "P1"],
      ["p2", "P2"],
      ["p3", "P3"],
    ],
  },
  size: {
    key: "size",
    name: "Size",
    dataType: "SINGLE_SELECT",
    options: [
      ["xs", "XS"],
      ["s", "S"],
      ["m", "M"],
      ["l", "L"],
      ["xl", "XL"],
    ],
  },
  "target-date": { key: "target-date", name: "Target date", dataType: "DATE", options: [] },
};

export interface DesiredProject {
  owner: string;
  repo: string;
  mode: ProjectAnswers["mode"];
  title: string;
  /** The board to use: the one being adopted, or the one already recorded. */
  number: number | null;
  fields: FieldSpec[];
}

export interface FieldOption {
  id: string;
  name: string;
  color?: string;
  description?: string;
}

export interface ObservedField {
  id: string;
  name: string;
  dataType: string;
  options: FieldOption[];
}

export interface ObservedProject {
  number: number;
  id: string;
  title: string;
  url: string;
  closed: boolean;
  owner: string;
  ownerType: ManifestProject["ownerType"];
  linked: boolean;
  fields: ObservedField[];
}

export type ProjectAction =
  "create" | "adopt" | "link" | "field-create" | "field-options" | "conflict" | "skip";

export interface ProjectEntry {
  id: string;
  kind: "project";
  action: ProjectAction;
  gated: boolean;
  reason: string;
  field?: ProjectField;
  /** Options to add. Existing ones stay as they are. */
  addOptions?: string[];
}

export interface ProjectPlan {
  desired: DesiredProject;
  /** The board the plan was made against; null when it would be created. */
  observed: ObservedProject | null;
  entries: ProjectEntry[];
  /** Why the live state could not be read; the entries are then empty. */
  blocked: { code: string; message: string; remediation: string } | null;
}

/** The board the answers ask for, or null when Projects are off. */
export function desiredProject(answers: Answers, manifest: Manifest | null): DesiredProject | null {
  const choice = answers.project;
  if (!choice?.enabled) return null;
  const recorded = manifest?.project?.number ?? null;
  return {
    owner: choice.owner,
    repo: answers.repo,
    mode: choice.mode,
    title: choice.title,
    number: choice.mode === "adopt" ? (choice.number ?? null) : recorded,
    // Status is the board's backbone, so it is always part of the mapping.
    fields: [...new Set<ProjectField>(["status", ...choice.fields])].map((key) => FIELD_SPECS[key]),
  };
}

interface ProjectJson {
  id: string;
  number: number;
  title: string;
  url: string;
  closed: boolean;
  owner: { login: string; type: string };
}

/** Read one board live, and remember its ids as verified for this run. Null when it is gone. */
export async function observeProject(
  ctx: ExecContext,
  owner: string,
  number: number,
  repo: string | null,
): Promise<ObservedProject | null> {
  let view: ProjectJson;
  try {
    view = await ghJson<ProjectJson>(ctx, [
      ...["project", "view", String(number), "--owner", owner],
      ...["--format", "json"],
    ]);
  } catch (error) {
    if (error instanceof CutwaterError && error.code === "NOT_FOUND") return null;
    throw error;
  }
  if (view.owner.login.toLowerCase() !== owner.toLowerCase())
    throw new CutwaterError("FORBIDDEN", `Project #${number} belongs to ${view.owner.login}`);
  ctx.projectIds.add(view.id);
  const data = await graphql<{
    node: { fields: { nodes: Partial<ObservedField>[] } } | null;
  }>(ctx, "projectFields", { id: view.id });
  const fields = (data?.node?.fields.nodes ?? []).flatMap((field) =>
    field.id !== undefined && field.name !== undefined
      ? [
          {
            id: field.id,
            name: field.name,
            dataType: field.dataType ?? "UNKNOWN",
            options: field.options ?? [],
          },
        ]
      : [],
  );
  for (const field of fields) ctx.projectFieldIds.add(field.id);
  const linked = repo === null ? null : await linkedProjects(ctx, repo);
  return {
    number: view.number,
    id: view.id,
    title: view.title,
    url: view.url,
    closed: view.closed,
    owner: view.owner.login,
    ownerType: view.owner.type === "Organization" ? "organization" : "user",
    linked: (linked ?? []).some((project) => project.number === view.number),
    fields,
  };
}

/** Open boards of the owner with exactly this title. */
export async function projectsTitled(
  ctx: ExecContext,
  owner: string,
  title: string,
): Promise<number[]> {
  const { projects } = await ghJson<{ projects: { number: number; title: string }[] }>(ctx, [
    ...["project", "list", "--owner", owner],
    ...["--limit", "1000", "--format", "json"],
  ]);
  return projects.filter((project) => project.title === title).map((project) => project.number);
}

/** The live field for a spec: by recorded id, then by name. */
export function matchField(
  spec: FieldSpec,
  observed: ObservedProject,
  recorded: ManifestProject | null,
): ObservedField | null {
  const id =
    recorded?.id === observed.id && (spec.key === "status" || spec.key === "priority")
      ? recorded.fields[spec.key]?.id
      : undefined;
  return (
    observed.fields.find((field) => field.id === id) ??
    observed.fields.find((field) => field.name.toLowerCase() === spec.name.toLowerCase()) ??
    null
  );
}

/** Manifest key → option id for the options that exist, by recorded id, then by name. */
export function matchOptions(
  spec: FieldSpec,
  field: ObservedField,
  recorded: ManifestProject | null,
): Record<string, string> {
  const known: Record<string, string | undefined> =
    spec.key === "status" || spec.key === "priority"
      ? { ...recorded?.fields[spec.key]?.options }
      : {};
  const found: Record<string, string> = {};
  for (const [key, name] of spec.options) {
    const option =
      field.options.find((o) => o.id === known[key]) ??
      field.options.find((o) => o.name.toLowerCase() === name.toLowerCase());
    if (option) found[key] = option.id;
  }
  return found;
}

/** Compare a board with what is wanted. Pure: every read happened before. */
export function diffProject(
  desired: DesiredProject,
  observed: ObservedProject | null,
  recorded: ManifestProject | null,
  /** A board nobody chose by number: found by its title. */
  foundByTitle = false,
): ProjectEntry[] {
  const entries: ProjectEntry[] = [];
  const add = (entry: Omit<ProjectEntry, "kind">) => entries.push({ ...entry, kind: "project" });
  const known = observed !== null && recorded?.id === observed.id;

  if (observed === null)
    add({
      id: "project-create",
      action: "create",
      gated: true,
      reason: `create the Project "${desired.title}" for ${desired.owner}`,
    });
  else if (observed.closed) {
    add({
      id: "project-conflict:closed",
      action: "conflict",
      gated: false,
      reason: `Project #${observed.number} is closed; reopen it on GitHub or choose another`,
    });
    return entries;
  } else if (!known)
    add({
      id: "project-adopt",
      action: "adopt",
      gated: true,
      reason: foundByTitle
        ? `Project #${observed.number} already has the title "${desired.title}": adopt it, or change project.title to create another`
        : `use the existing Project #${observed.number} "${observed.title}"`,
    });

  if (!observed?.linked)
    add({
      id: "project-link",
      action: "link",
      gated: true,
      reason: `link the Project to ${desired.repo}`,
    });

  // A yes to creating or adopting the board covers the fields it starts with.
  const covered = !known;
  for (const spec of desired.fields) {
    // GitHub gives every new Project a Status field with three options.
    const field: ObservedField | null =
      observed === null
        ? spec.key === "status"
          ? {
              id: "",
              name: "Status",
              dataType: "SINGLE_SELECT",
              options: ["Todo", "In Progress", "Done"].map((name) => ({ id: name, name })),
            }
          : null
        : matchField(spec, observed, recorded);
    if (field === null) {
      const names = spec.options.map(([, name]) => name);
      add({
        id: `project-field-create:${spec.key}`,
        action: "field-create",
        gated: !covered,
        field: spec.key,
        reason: `add the ${spec.name} field${names.length > 0 ? ` with ${names.join(", ")}` : ""}`,
      });
      continue;
    }
    if (field.dataType !== spec.dataType) {
      add({
        id: `project-conflict:${spec.key}`,
        action: "conflict",
        gated: false,
        field: spec.key,
        reason: `the board has a field "${field.name}" of type ${field.dataType}, but ${spec.name} needs ${spec.dataType}; rename that field on GitHub, or leave ${spec.key} out of project.fields`,
      });
      continue;
    }
    const present = matchOptions(spec, field, recorded);
    const missing = spec.options.filter(([key]) => !(key in present)).map(([, name]) => name);
    if (missing.length > 0)
      add({
        id: `project-field-options:${spec.key}`,
        action: "field-options",
        // On a board made in this run the options are part of creating it.
        gated: observed !== null,
        field: spec.key,
        addOptions: missing,
        reason: `add ${missing.join(", ")} to ${field.name}; its existing options stay`,
      });
  }
  if (entries.length === 0)
    add({
      id: "project",
      action: "skip",
      gated: false,
      reason: `Project #${observed?.number} already matches`,
    });
  return entries;
}

/** Desired, live state and entries. Never throws for a problem the user can fix later. */
export async function planProject(
  ctx: ExecContext,
  answers: Answers,
  manifest: Manifest | null,
  opts: { offline?: boolean; repoExists: boolean },
): Promise<ProjectPlan | null> {
  const desired = desiredProject(answers, manifest);
  if (desired === null) return null;
  const plan: ProjectPlan = { desired, observed: null, entries: [], blocked: null };
  if (opts.offline) {
    plan.blocked = {
      code: "OFFLINE",
      message: "The board was not checked in offline mode.",
      remediation: "Run `plan` again without --offline.",
    };
    return plan;
  }
  try {
    return { ...plan, ...(await liveDiff(ctx, desired, manifest?.project ?? null, opts)) };
  } catch (error) {
    if (!(error instanceof CutwaterError)) throw error;
    plan.blocked = {
      code: error.code === "SCOPE" ? "SCOPE_PROJECT" : error.code,
      message: error.message,
      remediation: error.remediation,
    };
    return plan;
  }
}

/** Read the board and diff it. Shared by planning and by `project ensure`. */
export async function liveDiff(
  ctx: ExecContext,
  desired: DesiredProject,
  recorded: ManifestProject | null,
  opts: { repoExists: boolean },
): Promise<Pick<ProjectPlan, "observed" | "entries">> {
  const repo = opts.repoExists ? desired.repo : null;
  if (desired.number !== null) {
    const observed = await observeProject(ctx, desired.owner, desired.number, repo);
    if (observed !== null) return { observed, entries: diffProject(desired, observed, recorded) };
    if (desired.mode === "adopt")
      return {
        observed: null,
        entries: [
          {
            id: "project-conflict:missing",
            kind: "project",
            action: "conflict",
            gated: false,
            reason: `${desired.owner} has no Project #${desired.number}`,
          },
        ],
      };
  }
  const [number, ...others] = await projectsTitled(ctx, desired.owner, desired.title);
  if (number === undefined)
    return { observed: null, entries: diffProject(desired, null, recorded) };
  if (others.length > 0)
    return {
      observed: null,
      entries: [
        {
          id: "project-conflict:title",
          kind: "project",
          action: "conflict",
          gated: false,
          reason: `Projects ${[number, ...others].map((n) => `#${n}`).join(", ")} all have the title "${desired.title}": set project.mode to adopt with the right number, or change the title`,
        },
      ],
    };
  const observed = await observeProject(ctx, desired.owner, number, repo);
  return { observed, entries: diffProject(desired, observed, recorded, true) };
}
