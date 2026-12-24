// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * GitHub Projects (ADR 0010): what the board should look like, what it looks
 * like now, the entries that lead from one to the other (read-only), and the
 * gated `project ensure` that applies them.
 *
 * Fields are matched by the id in the manifest first, which survives a rename
 * in the web UI, and by name (ignoring case) when no id is recorded. Existing
 * fields and options are never removed or renamed.
 */
import type { Answers, ProjectAnswers, ProjectField } from "./answers.ts";
import { CutwaterError } from "./errors.ts";
import { gh, ghJson, graphql, type ExecContext } from "./exec.ts";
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

/** The recorded board must still be the owner's; only then may its ids be used. */
export async function observeBoardId(ctx: ExecContext, project: ManifestProject): Promise<void> {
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

export interface ProjectHealth {
  status: "pass" | "fail" | "unknown";
  detail: string;
  /** Fields people renamed in the web UI. They still work, because ids are stored. */
  renamed: string[];
}

/** Compare the recorded board with the live one, by id. Read-only (audit item A18). */
export async function checkProject(
  ctx: ExecContext,
  recorded: ManifestProject,
  repo: string,
): Promise<ProjectHealth> {
  const fail = (detail: string, renamed: string[] = []): ProjectHealth => ({
    ...{ status: "fail", detail, renamed },
  });
  let live: ObservedProject | null;
  try {
    live = await observeProject(ctx, recorded.owner, recorded.number, repo);
  } catch (error) {
    if (!(error instanceof CutwaterError)) throw error;
    return { status: "unknown", detail: `${error.message}. ${error.remediation}`, renamed: [] };
  }
  if (live === null) return fail(`Project #${recorded.number} no longer exists`);
  if (live.id !== recorded.id) return fail(`Project #${recorded.number} is a different board now`);
  if (live.closed) return fail(`Project #${recorded.number} is closed`);
  if (!live.linked) return fail(`Project #${recorded.number} is not linked to ${repo}`);
  const renamed: string[] = [];
  const missing: string[] = [];
  for (const key of ["status", "priority"] as const) {
    const stored = recorded.fields[key];
    if (stored === undefined) continue;
    const spec = FIELD_SPECS[key];
    const field = live.fields.find((f) => f.id === stored.id);
    if (field === undefined) {
      missing.push(`the ${spec.name} field`);
      continue;
    }
    if (field.name !== spec.name) renamed.push(`"${spec.name}" → "${field.name}"`);
    const options: Record<string, string | undefined> = stored.options;
    for (const [option, name] of spec.options)
      if (options[option] !== undefined && !field.options.some((o) => o.id === options[option]))
        missing.push(`the ${spec.name} option ${name}`);
  }
  if (missing.length > 0) return fail(`missing on the board: ${missing.join(", ")}`, renamed);
  return { status: "pass", detail: "open, linked, all recorded fields and options exist", renamed };
}

// ── Applying (cw project ensure) ───────────────────────────────────────────

export type ProjectEntryResult =
  "done" | "already-current" | "declined" | "conflict" | "failed" | "not-run" | "planned";

export interface EnsureResult {
  status:
    | "applied"
    | "no-changes"
    | "needs-confirmation"
    | "declined"
    | "conflict"
    | "failed"
    | "dry-run";
  results: { id: string; result: ProjectEntryResult; detail?: string }[];
  /** What exists on GitHub now, also after a failure, so nothing is orphaned silently. */
  project: { number: number; url: string; linked: boolean } | null;
  pendingConfirmation: string[];
  error: CutwaterError | null;
  /** Verified state for the manifest; null unless every approved step verified. */
  manifestProject: ManifestProject | null;
  followUps: string[];
}

export const PROJECT_FOLLOW_UPS = [
  "Turn on the built-in workflows “Item closed” and “Pull request merged” (Project → ⋯ → Workflows), so finished work moves to Done. The API cannot do this.",
  "Optional: add a Board view grouped by Status, and turn on “Auto-add to project” if every new issue belongs on the board.",
];

/** Apply an approved project plan. Each step looks at the live board again before it writes. */
export async function ensureProject(
  ctx: ExecContext,
  plan: ProjectPlan,
  recorded: ManifestProject | null,
  approved: Set<string> | null,
): Promise<EnsureResult> {
  const result: EnsureResult = {
    status: "applied",
    results: [],
    project: null,
    pendingConfirmation: [],
    error: null,
    manifestProject: null,
    followUps: [],
  };
  const { desired } = plan;
  const owner = desired.owner;
  ctx.repo = desired.repo;
  const note = (id: string, outcome: ProjectEntryResult, detail?: string) =>
    result.results.push({ id, result: outcome, ...(detail === undefined ? {} : { detail }) });
  const stop = (status: EnsureResult["status"]) => {
    for (const entry of plan.entries)
      if (!result.results.some((item) => item.id === entry.id)) note(entry.id, "not-run");
    result.status = status;
    return result;
  };

  if (plan.entries.some((entry) => entry.action === "conflict")) {
    for (const entry of plan.entries)
      if (entry.action === "conflict") note(entry.id, "conflict", entry.reason);
    return stop("conflict");
  }
  const gated = plan.entries.filter((entry) => entry.gated).map((entry) => entry.id);
  if (approved === null && gated.length > 0 && !ctx.dryRun) {
    result.pendingConfirmation = gated;
    result.status = "needs-confirmation";
    return result;
  }
  const allowed = (entry: ProjectEntry) =>
    !entry.gated || ctx.dryRun || (approved?.has(entry.id) ?? false);
  const byAction = (action: ProjectAction) => plan.entries.find((e) => e.action === action);

  // Without a board of its own, or without the link, the rest has no meaning.
  for (const entry of plan.entries)
    if (["create", "adopt", "link"].includes(entry.action) && !allowed(entry))
      note(entry.id, "declined");
  if (result.results.length > 0) return stop("declined");

  let current: string | null = null;
  try {
    let live = await liveDiff(ctx, desired, recorded, { repoExists: true });
    const changed = drift(plan, live.entries);
    if (changed !== null) {
      note(changed.id, "conflict", `${changed.reason} (changed since the plan was made)`);
      return stop("conflict");
    }

    // 1. The board.
    let number = live.observed?.number ?? null;
    const create = byAction("create");
    if (create) {
      current = create.id;
      number = live.observed === null ? await createBoard(ctx, owner, desired.title) : number;
      note(create.id, ctx.dryRun ? "planned" : "done");
      if (ctx.dryRun) {
        for (const entry of plan.entries) if (entry !== create) note(entry.id, "planned");
        result.status = "dry-run";
        return result;
      }
    }
    if (number === null)
      throw new CutwaterError("REMOTE", "The Project was not found after it was created");
    const adopt = byAction("adopt");
    if (adopt) note(adopt.id, ctx.dryRun ? "planned" : "done");
    const look = async () => {
      const observed = await observeProject(ctx, owner, number, desired.repo);
      if (observed === null)
        throw new CutwaterError("CONFLICT", `Project #${number} disappeared during the run`);
      result.project = { number, url: observed.url, linked: observed.linked };
      return observed;
    };
    let observed = await look();

    // 2. The link.
    const link = byAction("link");
    if (link) {
      current = link.id;
      if (observed.linked) note(link.id, "already-current");
      else {
        await gh(ctx, [
          "project",
          "link",
          String(number),
          "--owner",
          owner,
          "--repo",
          desired.repo,
        ]);
        note(link.id, ctx.dryRun ? "planned" : "done");
      }
    }

    // 3. Fields and options, each against the board as it is right now.
    for (const entry of plan.entries) {
      if (entry.action !== "field-create" && entry.action !== "field-options") continue;
      if (!allowed(entry)) {
        note(entry.id, "declined");
        continue;
      }
      current = entry.id;
      const spec = FIELD_SPECS[entry.field as ProjectField];
      observed = await look();
      const field = matchField(spec, observed, recorded);
      if (field !== null && field.dataType !== spec.dataType) {
        note(entry.id, "conflict", `"${field.name}" now has type ${field.dataType}`);
        return stop("conflict");
      }
      if (entry.action === "field-create") {
        if (field !== null) {
          note(entry.id, "already-current", "someone added the field meanwhile");
          continue;
        }
        await createField(ctx, owner, number, spec, async () => {
          const again = await observeProject(ctx, owner, number, null);
          return again !== null && matchField(spec, again, recorded) !== null;
        });
      } else {
        if (field === null) {
          note(entry.id, "conflict", `the ${spec.name} field is gone`);
          return stop("conflict");
        }
        // Only what was approved: options missing now but not in the plan need a new yes.
        const present = new Set(field.options.map((option) => option.name.toLowerCase()));
        const add = (entry.addOptions ?? []).filter((name) => !present.has(name.toLowerCase()));
        if (add.length === 0) {
          note(entry.id, "already-current");
          continue;
        }
        await addOptions(ctx, field, spec, add, async () => {
          const again = await observeProject(ctx, owner, number, null);
          const names = again?.fields.find((f) => f.id === field.id)?.options ?? [];
          return add.every((name) => names.some((option) => option.name === name));
        });
      }
      note(entry.id, ctx.dryRun ? "planned" : "done");
    }
    if (ctx.dryRun) return stop("dry-run");

    // 4. Verify: what is still missing must be something the user declined.
    current = "verify";
    observed = await look();
    live = { observed, entries: diffProject(desired, observed, recorded) };
    const declined = new Set(
      result.results.filter((item) => item.result === "declined").map((item) => item.id),
    );
    const missing = live.entries.filter(
      (entry) => !["skip", "adopt"].includes(entry.action) && !declined.has(entry.id),
    );
    if (missing.length > 0)
      throw new CutwaterError(
        "CONFLICT",
        `Not verified on the board: ${missing.map((entry) => entry.reason).join("; ")}`,
      );
    result.manifestProject = manifestProjectOf(desired, observed, recorded, adopt !== undefined);
    result.followUps = PROJECT_FOLLOW_UPS;
    if (result.results.every((item) => item.result === "already-current"))
      result.status = "no-changes";
    return stop(result.status);
  } catch (error) {
    if (!(error instanceof CutwaterError)) throw error;
    result.error = error;
    if (current !== null && plan.entries.some((entry) => entry.id === current))
      note(current, "failed", error.message);
    return stop("failed");
  }
}

/** An entry the live board needs now that nobody was shown, or null. */
function drift(plan: ProjectPlan, live: ProjectEntry[]): ProjectEntry | null {
  return (
    live.find(
      (entry) =>
        entry.action !== "skip" &&
        !plan.entries.some(
          (known) =>
            known.id === entry.id &&
            (entry.addOptions ?? []).every((name) => known.addOptions?.includes(name)),
        ),
    ) ?? null
  );
}

async function createBoard(ctx: ExecContext, owner: string, title: string): Promise<number | null> {
  const args = ["project", "create", "--owner", owner, `--title=${title}`, "--format", "json"];
  const made = await gh(ctx, args, {
    reconcile: async () => {
      const [number] = await projectsTitled(ctx, owner, title);
      return number === undefined
        ? null
        : { code: 0, stdout: JSON.stringify({ number }), stderr: "" };
    },
  });
  return ctx.dryRun ? null : (JSON.parse(made.stdout) as { number: number }).number;
}

async function createField(
  ctx: ExecContext,
  owner: string,
  number: number,
  spec: FieldSpec,
  exists: () => Promise<boolean>,
): Promise<void> {
  const args = ["project", "field-create", String(number), "--owner", owner];
  args.push("--name", spec.name, "--data-type", spec.dataType, "--format", "json");
  if (spec.options.length > 0)
    args.push("--single-select-options", spec.options.map(([, name]) => name).join(","));
  await gh(ctx, args, { reconcile: async () => ((await exists()) ? LANDED : null) });
}

const LANDED = { code: 0, stdout: "", stderr: "" };

/** Send the full list: every existing option with its id, the new ones before Done. */
async function addOptions(
  ctx: ExecContext,
  field: ObservedField,
  spec: FieldSpec,
  names: string[],
  exists: () => Promise<boolean>,
): Promise<void> {
  const options: Partial<FieldOption>[] = field.options.map((option) => ({
    id: option.id,
    name: option.name,
    color: option.color ?? "GRAY",
    description: option.description ?? "",
  }));
  const done = options.findIndex((option) => option.name?.toLowerCase() === "done");
  const added = names.map((name) => ({
    name,
    color: OPTION_COLORS[name] ?? "GRAY",
    description: "",
  }));
  options.splice(spec.key === "status" && done !== -1 ? done : options.length, 0, ...added);
  await graphql(
    ctx,
    "updateFieldOptions",
    { fieldId: field.id, options },
    { reconcile: async () => ((await exists()) ? LANDED : null) },
  );
}

const OPTION_COLORS: Record<string, string> = {
  Todo: "GREEN",
  "In Progress": "YELLOW",
  "In Review": "BLUE",
  Blocked: "RED",
  Done: "PURPLE",
};

function manifestProjectOf(
  desired: DesiredProject,
  observed: ObservedProject,
  recorded: ManifestProject | null,
  adoptedNow: boolean,
): ManifestProject {
  const fieldOf = (key: "status" | "priority") => {
    const spec = desired.fields.find((field) => field.key === key);
    const field = spec ? matchField(spec, observed, recorded) : null;
    if (!spec || field === null) return null;
    const options = matchOptions(spec, field, recorded);
    return Object.keys(options).length === 0 ? null : { id: field.id, options };
  };
  const status = fieldOf("status");
  if (status === null)
    throw new CutwaterError(
      "CONFLICT",
      "The board has no usable Status field, so cutwater cannot map labels to it",
      undefined,
      "Run `plan` again and approve the Status entries.",
    );
  const priority = fieldOf("priority");
  const { owner, ownerType, number, id, title, url, linked } = observed;
  return {
    ...{ owner, ownerType, number, id, title, url, linked },
    adopted: recorded?.id === id ? recorded.adopted : adoptedNow,
    fields: { status, ...(priority === null ? {} : { priority }) },
  };
}
