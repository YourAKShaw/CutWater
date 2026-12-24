// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * Repository invariants (ADR 0017): short rules that span several files and
 * that no import shows. People write them, each with its source. This module
 * picks the ones a task touches and says when one can no longer be trusted.
 */
import type { Buffer } from "node:buffer";
import { CutwaterError } from "./errors.ts";
import { matches, pathProblem, patternProblem } from "./pathrules.ts";
import { strictJson } from "./policy.ts";
import { scanInjection, type InjectionSignal } from "./read.ts";

export const INVARIANTS_PATH = ".github/cutwater-invariants.json";
const MAX_BYTES = 128 * 1024;
const MAX_INVARIANTS = 100;
const MAX_TEXT = 400;

export type Source =
  /** A sentence or line that must still be in this file. */
  | { kind: "file"; path: string; quote: string }
  /** A maintainer's decision in an issue or pull request. */
  | { kind: "decision"; reference: string; confirmedBy: string };

export interface Invariant {
  id: string;
  rule: string;
  rationale: string;
  components: string[];
  paths: string[];
  source: Source;
  /** Shown to the agent, never run by the helper. */
  verify?: string;
  /** Ids of invariants this one disagrees with, until a maintainer settles it. */
  contradicts?: string[];
}

export interface Component {
  paths: string[];
  /** Components whose behavior depends on this one, or the other way round. */
  relatedTo: string[];
}

export interface InvariantFile {
  schemaVersion: 1;
  components: Record<string, Component>;
  invariants: Invariant[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value.length <= MAX_TEXT;
const NAME = /^[a-z][a-z0-9.-]{0,59}$/;

export function parseInvariants(bytes: Buffer): InvariantFile {
  const value = strictJson(bytes, INVARIANTS_PATH, MAX_BYTES);
  const problems: string[] = [];
  const only = (object: Record<string, unknown>, keys: string[], at: string) => {
    for (const key of Object.keys(object))
      if (!keys.includes(key)) problems.push(`${at} has the unknown property "${key}"`);
  };
  const patterns = (list: unknown, at: string) => {
    if (!Array.isArray(list) || list.length === 0) problems.push(`${at} must list patterns`);
    else
      for (const pattern of list as unknown[]) {
        const problem = typeof pattern === "string" ? patternProblem(pattern) : "is not text";
        if (problem) problems.push(`${at}: ${JSON.stringify(pattern)} ${problem}`);
      }
  };
  if (!isObject(value))
    throw new CutwaterError("VALIDATION", `${INVARIANTS_PATH} must be an object`);
  only(value, ["$schema", "schemaVersion", "components", "invariants"], "the file");
  if (value.schemaVersion !== 1) problems.push("schemaVersion must be 1");

  const components = isObject(value.components) ? value.components : {};
  if (!isObject(value.components)) problems.push("components must be an object");
  const named = (list: unknown, at: string) => {
    if (!Array.isArray(list)) problems.push(`${at} must be a list`);
    else
      for (const name of list as unknown[])
        if (typeof name !== "string" || !Object.hasOwn(components, name))
          problems.push(`${at}: ${JSON.stringify(name)} is not a component`);
  };
  for (const [name, component] of Object.entries(components)) {
    const at = `components.${name}`;
    if (!NAME.test(name)) problems.push(`${at} is not a lower-case name`);
    if (!isObject(component)) problems.push(`${at} must be an object`);
    else {
      only(component, ["paths", "relatedTo"], at);
      patterns(component.paths, `${at}.paths`);
      named(component.relatedTo, `${at}.relatedTo`);
    }
  }

  const list: unknown[] = Array.isArray(value.invariants) ? value.invariants : [];
  if (!Array.isArray(value.invariants) || list.length > MAX_INVARIANTS)
    problems.push(`invariants must be a list of at most ${MAX_INVARIANTS}`);
  const ids = new Set(list.map((entry) => (isObject(entry) ? entry.id : null)));
  if (ids.size !== list.length) problems.push("every invariant needs its own id");
  for (const [index, entry] of list.entries()) {
    if (!isObject(entry)) {
      problems.push(`invariants[${index}] must be an object`);
      continue;
    }
    const at = typeof entry.id === "string" ? entry.id : `invariants[${index}]`;
    const keys = ["id", "rule", "rationale", "components", "paths", "source", "verify"];
    only(entry, [...keys, "contradicts"], at);
    if (typeof entry.id !== "string" || !NAME.test(entry.id))
      problems.push(`${at}: id must be a lower-case name`);
    for (const key of ["rule", "rationale", ...(entry.verify === undefined ? [] : ["verify"])])
      if (!isText(entry[key])) problems.push(`${at}: ${key} must be 1 to ${MAX_TEXT} characters`);
    named(entry.components, `${at}.components`);
    patterns(entry.paths, `${at}.paths`);
    if (entry.contradicts !== undefined) {
      const others: unknown[] = Array.isArray(entry.contradicts) ? entry.contradicts : [null];
      if (others.some((id) => id === entry.id || !ids.has(id)))
        problems.push(`${at}: contradicts must list other ids`);
    }
    // Without a source a rule is only somebody's guess.
    const source = entry.source;
    if (isObject(source) && source.kind === "file") {
      only(source, ["kind", "path", "quote"], `${at}.source`);
      const problem = typeof source.path === "string" ? pathProblem(source.path) : "is missing";
      if (problem) problems.push(`${at}: source.path ${problem}`);
      if (!isText(source.quote) || normal(source.quote).length < 10)
        problems.push(`${at}: source.quote must be 10 to ${MAX_TEXT} characters of that file`);
    } else if (isObject(source) && source.kind === "decision") {
      only(source, ["kind", "reference", "confirmedBy"], `${at}.source`);
      if (typeof source.reference !== "string" || !/^#[1-9]\d{0,8}$/.test(source.reference))
        problems.push(`${at}: source.reference must be an issue or PR such as #12`);
      if (
        typeof source.confirmedBy !== "string" ||
        !/^[A-Za-z0-9-]{1,39}$/.test(source.confirmedBy)
      )
        problems.push(`${at}: source.confirmedBy must be a GitHub login`);
    } else problems.push(`${at}: source must be a file with a quote, or a decision`);
  }
  if (problems.length > 0)
    throw new CutwaterError("VALIDATION", `${INVARIANTS_PATH} is invalid: ${problems.join("; ")}`);
  return value as unknown as InvariantFile;
}

/** Line breaks and indentation may change without changing what a sentence says. */
const normal = (text: string) => text.replace(/\s+/g, " ").trim();

export interface Repository {
  /** Every tracked file. */
  files: string[];
  /** The text of a file, or null. */
  read: (path: string) => string | null;
}

export interface Checked {
  invariant: Invariant;
  /** Why it must not be followed blindly; empty when nothing speaks against it. */
  doubts: string[];
}

export function checkInvariants(file: InvariantFile, repository: Repository): Checked[] {
  return file.invariants.map((invariant) => {
    const doubts: string[] = [];
    const { source } = invariant;
    if (source.kind === "file") {
      const text = repository.read(source.path);
      if (text === null) doubts.push(`its source ${source.path} is gone`);
      else if (!normal(text).includes(normal(source.quote)))
        doubts.push(`its source ${source.path} no longer says what is quoted`);
    }
    for (const pattern of invariant.paths)
      if (!repository.files.some((path) => matches(pattern, path)))
        doubts.push(`no file matches ${pattern} any more`);
    const against = file.invariants
      .filter(
        (other) =>
          invariant.contradicts?.includes(other.id) || other.contradicts?.includes(invariant.id),
      )
      .map((other) => other.id);
    if (against.length > 0) doubts.push(`it contradicts ${against.join(", ")}`);
    return { invariant, doubts };
  });
}

export interface Supplied extends Checked {
  /** Why it was picked, for people who want to check the choice. */
  because: string;
}

export interface Selection {
  supplied: Supplied[];
  /** Left out on purpose, so that a wrong omission can be noticed. */
  omitted: string[];
}

/**
 * The invariants for a task. `changed` are its files; `context` are files its
 * dependency graph or the agent added. Related components count one step far.
 */
export function selectInvariants(
  file: InvariantFile,
  checked: Checked[],
  changed: string[],
  context: string[],
): Selection {
  const inside = (name: string, paths: string[]) =>
    paths.find((path) => file.components[name]?.paths.some((pattern) => matches(pattern, path)));
  const names = Object.keys(file.components);
  const touched = new Map<string, string>();
  for (const name of names) {
    const path = inside(name, changed);
    if (path !== undefined) touched.set(name, `${path} is in ${name}`);
  }
  const related = new Map<string, string>();
  for (const name of names) {
    if (touched.has(name)) continue;
    const near = [...touched.keys()].find(
      (other) =>
        file.components[name]?.relatedTo.includes(other) ||
        file.components[other]?.relatedTo.includes(name),
    );
    if (near !== undefined) related.set(name, `${name} is related to ${near}`);
  }
  const reason = (invariant: Invariant): string | null => {
    for (const [paths, label] of [
      [changed, "is changed"],
      [context, "is in the task's context"],
    ] as const)
      for (const path of paths)
        if (invariant.paths.some((pattern) => matches(pattern, path))) return `${path} ${label}`;
    for (const map of [touched, related])
      for (const name of invariant.components) if (map.has(name)) return map.get(name) ?? null;
    return null;
  };
  const selection: Selection = { supplied: [], omitted: [] };
  for (const entry of checked) {
    const because = reason(entry.invariant);
    if (because === null) selection.omitted.push(entry.invariant.id);
    else selection.supplied.push({ ...entry, because });
  }
  return selection;
}

const sourceText = (source: Source) =>
  source.kind === "file" ? source.path : `${source.reference}, confirmed by ${source.confirmedBy}`;

/** The text for the agent. Doubtful rules come last and are marked as such. */
export function describeSelection(selection: Selection): string[] {
  const good = selection.supplied.filter((entry) => entry.doubts.length === 0);
  const doubtful = selection.supplied.filter((entry) => entry.doubts.length > 0);
  return [
    ...good.flatMap(({ invariant, because }) => [
      `[${invariant.id}] ${invariant.rule}`,
      `   Why: ${invariant.rationale}`,
      `   Source: ${sourceText(invariant.source)}. Picked because ${because}.`,
      ...(invariant.verify ? [`   To verify: ${invariant.verify}`] : []),
    ]),
    ...(doubtful.length > 0
      ? ["Do not rely on these. Check the code, and tell the user what is wrong:"]
      : []),
    ...doubtful.map(
      ({ invariant, doubts }) => `[${invariant.id}] ${invariant.rule} (${doubts.join("; ")})`,
    ),
  ];
}

/** The file is repository content, so its text is scanned like any other. */
export const signalsOf = (file: InvariantFile): InjectionSignal[] =>
  file.invariants.flatMap((entry) =>
    [entry.rule, entry.rationale, entry.verify ?? ""].flatMap((text) =>
      scanInjection(text, entry.id),
    ),
  );

/** Roughly, for comparing cost: four characters are about one token. */
export const roughTokens = (lines: string[]): number => Math.ceil(lines.join("\n").length / 4);
