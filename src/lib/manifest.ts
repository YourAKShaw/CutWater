// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * The setup manifest at .github/cutwater.json. It records only what was
 * applied and verified (invariant I8), and per-file hashes let upgrades tell
 * untouched templates from user edits. Validation mirrors
 * assets/manifest.schema.json without a JSON Schema dependency.
 */
import { join } from "node:path";
import type { Answers } from "./answers.ts";
import { botListProblems } from "./botlist.ts";
import { readText } from "./fsutil.ts";
import { trackerProblems, type Tracker } from "./title.ts";
import { MANIFEST_PATH, MANIFEST_SCHEMA_URL, SCHEMA_VERSIONS } from "../version.ts";

export interface ManifestFile {
  template: string;
  sha256: string;
}

/** Projects as chosen in the interview (v2). */
export interface ProjectChoice {
  enabled: boolean;
  mode: "create" | "adopt";
  title: string;
  fields: string[];
  seed: boolean;
  /** Which cards the board holds; missing means "issues", one card per task. */
  items?: (typeof PROJECT_ITEMS)[number];
  /** The approved first issues exist, so setup never offers to seed again. */
  seeded?: true;
}

export const PROJECT_ITEMS = ["issues", "issues+prs"] as const;

export const STATUS_OPTIONS = ["todo", "inProgress", "inReview", "blocked", "done"] as const;
export const PRIORITY_OPTIONS = ["p0", "p1", "p2", "p3"] as const;

export interface ManifestProjectField<K extends string> {
  id: string;
  /** Only options that exist on the board; the user may decline to add the rest. */
  options: Partial<Record<K, string>>;
}

/**
 * The Project as applied (v2). Node ids are recorded only after they were
 * verified live on the Project (invariant I8); the number is for humans and
 * gh commands, the id for GraphQL item edits. Item ids are never stored.
 */
export interface ManifestProject {
  owner: string;
  ownerType: "user" | "organization";
  number: number;
  id: string;
  title: string;
  url: string;
  linked: boolean;
  adopted: boolean;
  fields: {
    status: ManifestProjectField<(typeof STATUS_OPTIONS)[number]>;
    /** Absent when the Priority field was not chosen, or the user declined to create it. */
    priority?: ManifestProjectField<(typeof PRIORITY_OPTIONS)[number]>;
  };
}

export interface Manifest {
  $schema?: string;
  schemaVersion: 1 | 2;
  skillVersion: string;
  createdAt: string;
  updatedAt: string;
  repo: string;
  defaultBranch: string;
  choices: {
    visibility: string;
    stack: string;
    license: string;
    ci: string[];
    dependencyBot: string;
    wiki: boolean;
    /** v1 only; deprecated, still read. Use migrateProjectChoice. */
    projectsBoard?: string | null;
    /** v2 only. */
    project?: ProjectChoice;
    ruleset: boolean;
    coderabbit?: string;
    emojiLabels?: boolean;
    acceptOrgDefaults?: boolean;
    copyrightYear?: string;
    copyrightHolder?: string;
    maintainer?: string;
    securityContact?: string;
    /** v2 only. The maintainer's own bots, trusted by `cw read`. */
    trustedBots?: string[];
    /** v2 only. Third-party review bots the repository opted in to. */
    trustedReviewers?: string[];
    /** v2 only. Who acts on GitHub; missing means it was never asked. */
    identity?: "bot" | "user";
    /** v2 only. The external tracker issue titles link to; missing means none. */
    tracker?: Tracker;
    /** v2 only. The tracker project key, such as ABC. */
    trackerKey?: string;
  };
  applied: {
    files: Record<string, ManifestFile>;
    labels: string[];
    rulesetId?: number | null;
  };
  /** v2 only. */
  project?: ManifestProject;
  /** v2 only. The verified App bot. Never the key, its path or a token. */
  bot?: ManifestBot;
  /** v2 only. The human-only merge guard, as last verified live. */
  mergeGuard?: ManifestMergeGuard;
  /** v2 only. People who may approve a file scope. Trusted only from the default branch. */
  scopeGuard?: { approvers: { login: string; id: number }[] };
}

function scopeGuardProblems(value: unknown): string[] {
  const list = isObject(value) && Object.keys(value).length === 1 ? value.approvers : null;
  return Array.isArray(list) &&
    list.length > 0 &&
    list.length <= 20 &&
    list.every(
      (entry: unknown) =>
        isObject(entry) &&
        Object.keys(entry).length === 2 &&
        typeof entry.login === "string" &&
        Number.isSafeInteger(entry.id),
    )
    ? []
    : ["scopeGuard.approvers must list 1 to 20 people as {login, id}"];
}

export interface ManifestMergeGuard {
  human: { login: string; id: number };
  agent: string;
  rulesetId: number;
  branch: string;
  /** GitHub's own timestamp of the verified ruleset; another value means it was edited. */
  updatedAt: string;
  /** A person's record that GitHub refused a merge by the agent under this very ruleset. */
  denial?: { evidence: string; recordedAt: string };
}

function mergeGuardProblems(value: unknown): string[] {
  if (!isObject(value)) return ["mergeGuard must be an object"];
  const errors: string[] = [];
  const known = ["human", "agent", "rulesetId", "branch", "updatedAt", "denial"];
  for (const key of Object.keys(value))
    if (!known.includes(key)) errors.push(`unknown mergeGuard property "${key}"`);
  const { human, denial } = value;
  if (!isObject(human) || typeof human.login !== "string" || !Number.isSafeInteger(human.id))
    errors.push("mergeGuard.human must have a login and an integer id");
  for (const key of ["agent", "branch", "updatedAt"])
    if (typeof value[key] !== "string" || value[key] === "")
      errors.push(`mergeGuard.${key} must be a non-empty string`);
  if (!Number.isSafeInteger(value.rulesetId))
    errors.push("mergeGuard.rulesetId must be an integer");
  if (
    denial !== undefined &&
    (!isObject(denial) ||
      typeof denial.evidence !== "string" ||
      !denial.evidence.startsWith("https://github.com/") ||
      typeof denial.recordedAt !== "string")
  )
    errors.push("mergeGuard.denial must have a github.com evidence link and recordedAt");
  return errors;
}

export interface ManifestBot {
  slug: string;
  login: string;
  installationId: number;
  permissions: Record<string, string>;
}

function botProblems(value: unknown): string[] {
  if (!isObject(value)) return ["bot must be an object"];
  const errors: string[] = [];
  for (const key of Object.keys(value))
    if (!["slug", "login", "installationId", "permissions"].includes(key))
      errors.push(`unknown bot property "${key}"`);
  if (typeof value.slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(value.slug))
    errors.push("bot.slug must be an App slug");
  if (value.login !== `${String(value.slug)}[bot]`) errors.push("bot.login must be <slug>[bot]");
  if (!Number.isSafeInteger(value.installationId))
    errors.push("bot.installationId must be an integer");
  if (
    !isObject(value.permissions) ||
    !Object.values(value.permissions).every((level) =>
      ["read", "write", "admin"].includes(String(level)),
    )
  )
    errors.push("bot.permissions must map names to read, write or admin");
  return errors;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const CHOICE_KEYS = new Set([
  "visibility",
  "stack",
  "license",
  "ci",
  "dependencyBot",
  "wiki",
  "projectsBoard",
  "project",
  "ruleset",
  "coderabbit",
  "emojiLabels",
  "acceptOrgDefaults",
  "copyrightYear",
  "copyrightHolder",
  "maintainer",
  "securityContact",
  "trustedBots",
  "trustedReviewers",
  "tracker",
  "trackerKey",
  "identity",
]);
/** Choices that only a v2 manifest may hold; choosing one upgrades the manifest. */
const V2_CHOICES = [
  "project",
  "trustedBots",
  "trustedReviewers",
  "tracker",
  "trackerKey",
  "identity",
] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Returns a list of problems; empty means valid. */
export function validateManifest(value: unknown): string[] {
  const errors: string[] = [];
  if (!isObject(value)) return ["manifest must be a JSON object"];
  const allowed = new Set([
    "$schema",
    "schemaVersion",
    "skillVersion",
    "createdAt",
    "updatedAt",
    "repo",
    "defaultBranch",
    "choices",
    "applied",
    "project",
    "bot",
    "mergeGuard",
    "scopeGuard",
  ]);
  for (const key of Object.keys(value))
    if (!allowed.has(key)) errors.push(`unknown property "${key}"`);
  if (!SCHEMA_VERSIONS.includes(value.schemaVersion as number))
    errors.push(`schemaVersion must be one of ${SCHEMA_VERSIONS.join(", ")}`);
  const v2 = value.schemaVersion === 2;
  if ("project" in value) {
    if (!v2) errors.push("project needs schemaVersion 2");
    errors.push(...validateProject(value.project));
  }
  if (
    typeof value.skillVersion !== "string" ||
    !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(value.skillVersion)
  ) {
    errors.push("skillVersion must be a semantic version");
  }
  for (const key of ["createdAt", "updatedAt"]) {
    if (typeof value[key] !== "string" || !ISO.test(value[key] as string))
      errors.push(`${key} must be an ISO 8601 date-time`);
  }
  if (typeof value.repo !== "string" || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(value.repo)) {
    errors.push("repo must look like owner/name");
  }
  if (typeof value.defaultBranch !== "string" || value.defaultBranch === "")
    errors.push("defaultBranch must be a non-empty string");

  const choices = value.choices;
  if (!isObject(choices)) errors.push("choices must be an object");
  else {
    for (const key of Object.keys(choices))
      if (!CHOICE_KEYS.has(key)) errors.push(`unknown choice "${key}"`);
    const inSet = (key: string, values: string[]) => {
      if (!values.includes(choices[key] as string))
        errors.push(`choices.${key} must be one of ${values.join(", ")}`);
    };
    inSet("visibility", ["private", "public", "internal"]);
    inSet("stack", ["node-ts", "node", "python", "go", "generic"]);
    inSet("license", ["MIT", "Apache-2.0", "GPL-3.0", "none"]);
    inSet("dependencyBot", ["dependabot", "renovate", "none"]);
    if (
      !Array.isArray(choices.ci) ||
      !choices.ci.every((item) => ["lint", "test", "build", "release"].includes(item as string)) ||
      new Set(choices.ci).size !== choices.ci.length
    ) {
      errors.push("choices.ci must be a list of distinct lint, test, build, release");
    }
    if ("coderabbit" in choices) inSet("coderabbit", ["off", "quiet", "chill", "assertive"]);
    for (const key of ["wiki", "ruleset"])
      if (typeof choices[key] !== "boolean") errors.push(`choices.${key} must be boolean`);
    for (const key of ["emojiLabels", "acceptOrgDefaults"]) {
      if (key in choices && typeof choices[key] !== "boolean")
        errors.push(`choices.${key} must be boolean`);
    }
    if (
      (!v2 && !("projectsBoard" in choices)) ||
      ("projectsBoard" in choices &&
        choices.projectsBoard !== null &&
        typeof choices.projectsBoard !== "string")
    ) {
      errors.push("choices.projectsBoard must be a string or null");
    }
    for (const key of V2_CHOICES)
      if (key in choices && !v2) errors.push(`choices.${key} needs schemaVersion 2`);
    if ("project" in choices) errors.push(...validateProjectChoice(choices.project));
    errors.push(...trackerProblems(choices.tracker, choices.trackerKey).map((p) => `choices.${p}`));
    if ("identity" in choices && !["bot", "user"].includes(String(choices.identity)))
      errors.push("choices.identity must be bot or user");
    if ("scopeGuard" in value) {
      if (!v2) errors.push("scopeGuard needs schemaVersion 2");
      errors.push(...scopeGuardProblems(value.scopeGuard));
    }
    if ("mergeGuard" in value) {
      if (!v2) errors.push("mergeGuard needs schemaVersion 2");
      errors.push(...mergeGuardProblems(value.mergeGuard));
    }
    if ("bot" in value) {
      if (!v2) errors.push("bot needs schemaVersion 2");
      if (choices.identity !== "bot") errors.push("bot needs choices.identity bot");
      errors.push(...botProblems(value.bot));
    }
    for (const key of ["trustedBots", "trustedReviewers"] as const)
      if (key in choices) errors.push(...botListProblems(`choices.${key}`, choices[key]));
  }

  const applied = value.applied;
  if (!isObject(applied)) errors.push("applied must be an object");
  else {
    for (const key of Object.keys(applied)) {
      if (!["files", "labels", "rulesetId"].includes(key))
        errors.push(`unknown applied property "${key}"`);
    }
    if (!isObject(applied.files)) errors.push("applied.files must be an object");
    else {
      for (const [path, entry] of Object.entries(applied.files)) {
        if (
          !isObject(entry) ||
          typeof entry.template !== "string" ||
          typeof entry.sha256 !== "string" ||
          !/^[0-9a-f]{64}$/.test(entry.sha256)
        ) {
          errors.push(`applied.files["${path}"] needs a template and a sha256`);
        }
      }
    }
    if (
      !Array.isArray(applied.labels) ||
      !applied.labels.every((label) => typeof label === "string")
    ) {
      errors.push("applied.labels must be a list of names");
    }
    if (
      "rulesetId" in applied &&
      applied.rulesetId !== null &&
      !Number.isInteger(applied.rulesetId)
    ) {
      errors.push("applied.rulesetId must be an integer or null");
    }
  }
  return errors;
}

function validateProjectChoice(value: unknown): string[] {
  if (!isObject(value)) return ["choices.project must be an object"];
  const errors: string[] = [];
  for (const key of Object.keys(value)) {
    if (!["enabled", "mode", "title", "fields", "seed", "items", "seeded"].includes(key))
      errors.push(`unknown choices.project property "${key}"`);
  }
  for (const key of ["enabled", "seed"])
    if (typeof value[key] !== "boolean") errors.push(`choices.project.${key} must be boolean`);
  if (value.mode !== "create" && value.mode !== "adopt")
    errors.push("choices.project.mode must be create or adopt");
  if (typeof value.title !== "string") errors.push("choices.project.title must be a string");
  if ("seeded" in value && value.seeded !== true)
    errors.push("choices.project.seeded must be true when present");
  if ("items" in value && !(PROJECT_ITEMS as readonly unknown[]).includes(value.items))
    errors.push(`choices.project.items must be one of: ${PROJECT_ITEMS.join(", ")}`);
  if (
    !Array.isArray(value.fields) ||
    !value.fields.every((field) => typeof field === "string") ||
    new Set(value.fields).size !== value.fields.length
  ) {
    errors.push("choices.project.fields must be a list of distinct names");
  }
  return errors;
}

function validateField(name: string, value: unknown, options: readonly string[]): string[] {
  const at = `project.fields.${name}`;
  if (!isObject(value)) return [`${at} must be an object`];
  const errors: string[] = [];
  for (const key of Object.keys(value))
    if (key !== "id" && key !== "options") errors.push(`unknown ${at} property "${key}"`);
  if (typeof value.id !== "string" || value.id === "") errors.push(`${at}.id must be a node id`);
  const opts = value.options;
  if (!isObject(opts)) return [...errors, `${at}.options must be an object`];
  for (const key of Object.keys(opts))
    if (!options.includes(key)) errors.push(`unknown ${at} option "${key}"`);
  if (Object.keys(opts).length === 0) errors.push(`${at}.options must not be empty`);
  for (const key of options)
    if (key in opts && (typeof opts[key] !== "string" || opts[key] === ""))
      errors.push(`${at}.options.${key} must be an option id`);
  return errors;
}

function validateProject(value: unknown): string[] {
  if (!isObject(value)) return ["project must be an object"];
  const errors: string[] = [];
  const keys = [
    "owner",
    "ownerType",
    "number",
    "id",
    "title",
    "url",
    "linked",
    "adopted",
    "fields",
  ];
  for (const key of Object.keys(value))
    if (!keys.includes(key)) errors.push(`unknown project property "${key}"`);
  if (typeof value.owner !== "string" || !/^[A-Za-z0-9-]+$/.test(value.owner))
    errors.push("project.owner must be a login");
  if (value.ownerType !== "user" && value.ownerType !== "organization")
    errors.push("project.ownerType must be user or organization");
  if (!Number.isInteger(value.number) || (value.number as number) < 1)
    errors.push("project.number must be a positive integer");
  for (const key of ["id", "title"])
    if (typeof value[key] !== "string" || value[key] === "")
      errors.push(`project.${key} must be a non-empty string`);
  if (typeof value.url !== "string" || !value.url.startsWith("https://github.com/"))
    errors.push("project.url must be a github.com URL");
  for (const key of ["linked", "adopted"])
    if (typeof value[key] !== "boolean") errors.push(`project.${key} must be boolean`);
  const fields = value.fields;
  if (!isObject(fields)) errors.push("project.fields must be an object");
  else {
    for (const key of Object.keys(fields))
      if (key !== "status" && key !== "priority") errors.push(`unknown project field "${key}"`);
    errors.push(...validateField("status", fields.status, STATUS_OPTIONS));
    if ("priority" in fields)
      errors.push(...validateField("priority", fields.priority, PRIORITY_OPTIONS));
  }
  return errors;
}

/**
 * The Project choice in v2 shape, from either version. The v1
 * `projectsBoard` string was a board title that nothing ever filled.
 */
export function migrateProjectChoice(choices: Manifest["choices"]): ProjectChoice | null {
  if (choices.project) return choices.project;
  if (typeof choices.projectsBoard === "string" && choices.projectsBoard !== "") {
    return {
      enabled: true,
      mode: "create",
      title: choices.projectsBoard,
      fields: ["status", "priority"],
      seed: false,
    };
  }
  return null;
}

export interface ManifestRead {
  exists: boolean;
  manifest: Manifest | null;
  errors: string[];
}

export function readManifest(root: string): ManifestRead {
  const text = readText(join(root, MANIFEST_PATH));
  if (text === null) return { exists: false, manifest: null, errors: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      exists: true,
      manifest: null,
      errors: [`not valid JSON: ${(error as Error).message}`],
    };
  }
  const errors = validateManifest(parsed);
  return { exists: true, manifest: errors.length === 0 ? (parsed as Manifest) : null, errors };
}

export function choicesFrom(answers: Answers): Manifest["choices"] {
  return {
    visibility: answers.visibility,
    stack: answers.stack,
    license: answers.license,
    ci: [...answers.ci],
    dependencyBot: answers.dependencyBot,
    wiki: answers.wiki,
    projectsBoard: answers.projectsBoard,
    ruleset: answers.ruleset,
    // Recorded only when chosen, so manifests written before this field stay byte-identical.
    ...(answers.coderabbit && answers.coderabbit !== "off"
      ? { coderabbit: answers.coderabbit }
      : {}),
    emojiLabels: answers.emojiLabels,
    acceptOrgDefaults: answers.acceptOrgDefaults,
    copyrightYear: answers.copyrightYear,
    copyrightHolder: answers.copyrightHolder,
    maintainer: answers.maintainer,
    securityContact: answers.securityContact,
  };
}

export interface BuildManifestInput {
  previous: Manifest | null;
  /**
   * The Project verified live in this run. Setting it (or a v2 previous
   * manifest) makes the manifest v2; otherwise it stays v1, byte for byte.
   */
  project?: ManifestProject;
  answers: Answers;
  skillVersion: string;
  files: Record<string, ManifestFile>;
  labels: string[];
  now: string;
}

/** Build the next manifest; timestamps change only when content changes. */
export function buildManifest(input: BuildManifestInput): { manifest: Manifest; changed: boolean } {
  const sortedFiles = Object.fromEntries(
    Object.entries(input.files).sort(([a], [b]) => a.localeCompare(b)),
  );
  const project = input.project ?? input.previous?.project;
  const choices = choicesFrom(input.answers);
  // An answers file that does not mention a list keeps the recorded one; [] clears it.
  for (const key of ["trustedBots", "trustedReviewers"] as const) {
    const list = input.answers[key] ?? input.previous?.choices[key] ?? [];
    if (list.length > 0) choices[key] = [...list];
  }
  const identity = input.answers.identity ?? input.previous?.choices.identity;
  if (identity !== undefined) choices.identity = identity;
  const bot = identity === "bot" ? input.previous?.bot : undefined;
  // The tracker follows the same rule; its key belongs to it, so they move together.
  const from = input.answers.tracker === undefined ? input.previous?.choices : input.answers;
  if (from?.tracker !== undefined && from.tracker !== "none") {
    choices.tracker = from.tracker;
    if (from.trackerKey) choices.trackerKey = from.trackerKey;
  }
  const v2 =
    project !== undefined ||
    input.previous?.schemaVersion === 2 ||
    V2_CHOICES.some((key) => choices[key] !== undefined);
  if (v2) {
    // v2 records the Project choice in its own shape and drops the v1 field.
    const fromAnswers = input.answers.project;
    const choice = fromAnswers
      ? {
          enabled: fromAnswers.enabled,
          mode: fromAnswers.mode,
          title: fromAnswers.title,
          fields: [...fromAnswers.fields],
          seed: fromAnswers.seed,
          ...(fromAnswers.items === undefined || fromAnswers.items === "issues"
            ? {}
            : { items: fromAnswers.items }),
          ...(input.previous?.choices.project?.seeded === true ? { seeded: true as const } : {}),
        }
      : migrateProjectChoice({
          ...choices,
          ...(input.previous?.choices.project ? { project: input.previous.choices.project } : {}),
        });
    delete choices.projectsBoard;
    if (choice) choices.project = choice;
  }
  const next: Manifest = {
    $schema: MANIFEST_SCHEMA_URL,
    schemaVersion: v2 ? 2 : 1,
    skillVersion: input.skillVersion,
    createdAt: input.previous?.createdAt ?? input.now,
    updatedAt: input.previous?.updatedAt ?? input.now,
    repo: input.answers.repo,
    defaultBranch: input.answers.defaultBranch,
    choices,
    applied: {
      files: sortedFiles,
      labels: [...input.labels].sort((a, b) => a.localeCompare(b)),
      rulesetId: input.previous?.applied.rulesetId ?? null,
    },
    ...(project ? { project } : {}),
    ...(bot ? { bot } : {}),
    ...(input.previous?.scopeGuard ? { scopeGuard: input.previous.scopeGuard } : {}),
    ...(input.previous?.mergeGuard ? { mergeGuard: input.previous.mergeGuard } : {}),
  };
  const changed =
    input.previous === null ||
    serializeManifest({ ...next, updatedAt: "" }) !==
      serializeManifest({ ...input.previous, updatedAt: "" });
  if (changed) next.updatedAt = input.now;
  return { manifest: next, changed };
}

/** The same manifest as v2, with the v1 Projects field moved to its new shape. */
function asV2(manifest: Manifest, now: string): Manifest {
  const choices = { ...manifest.choices };
  delete choices.projectsBoard;
  const project = migrateProjectChoice(manifest.choices);
  return {
    ...manifest,
    schemaVersion: 2,
    updatedAt: now,
    choices: { ...choices, ...(project ? { project } : {}) },
  };
}

/** Record a verified bot; the same object comes back when nothing changed. */
export function withBot(manifest: Manifest, bot: ManifestBot, now: string): Manifest {
  if (manifest.choices.identity === "bot" && JSON.stringify(manifest.bot) === JSON.stringify(bot))
    return manifest;
  const next = asV2(manifest, now);
  return { ...next, choices: { ...next.choices, identity: "bot" }, bot };
}

/** Record who may approve a file scope; the same object comes back when nothing changed. */
export function withApprovers(
  manifest: Manifest,
  approvers: { login: string; id: number }[],
  now: string,
): Manifest {
  return JSON.stringify(manifest.scopeGuard?.approvers) === JSON.stringify(approvers)
    ? manifest
    : { ...asV2(manifest, now), scopeGuard: { approvers } };
}

/** Record a verified guard. A changed ruleset or agent drops the old refusal record. */
export function withGuard(manifest: Manifest, guard: ManifestMergeGuard, now: string): Manifest {
  const { denial, ...old } = manifest.mergeGuard ?? {};
  const { denial: given, ...facts } = guard;
  const kept = given ?? (JSON.stringify(old) === JSON.stringify(facts) ? denial : undefined);
  const mergeGuard = { ...facts, ...(kept ? { denial: kept } : {}) };
  return JSON.stringify(manifest.mergeGuard) === JSON.stringify(mergeGuard)
    ? manifest
    : { ...asV2(manifest, now), mergeGuard };
}

export function serializeManifest(manifest: Manifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
