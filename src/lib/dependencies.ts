// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * The rule `npm-direct-dependency-names`: which package names does a change
 * add to a package.json? Pure: it compares two sets of files. Every tracked
 * manifest counts, wherever it is, so none can be hidden.
 */
import { CutwaterError } from "./errors.ts";
import { strictJson, type DependencyRule } from "./policy.ts";

/** Text files by path: the package.json and package-lock.json files of one version. */
export type Files = ReadonlyMap<string, Buffer>;

export type RuleStatus = "PASS" | "BLOCKED" | "UNKNOWN" | "UNSUPPORTED";
export interface RuleResult {
  ruleId: string;
  status: RuleStatus;
  evidence: string[];
}

const MAX_BYTES = 32 * 1024 * 1024;
const FOREIGN_LOCKS = ["pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folder = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/** Files the rule must read, and those whose mere presence matters. */
export const isDependencyFile = (path: string): boolean =>
  ["package.json", "package-lock.json", ...FOREIGN_LOCKS].includes(baseName(path));

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function sectionsOf(rule: DependencyRule): string[] {
  return [
    "dependencies",
    ...(rule.includeDevDependencies ? ["devDependencies"] : []),
    ...(rule.includeOptionalDependencies ? ["optionalDependencies"] : []),
    ...(rule.includePeerDependencies ? ["peerDependencies"] : []),
  ];
}

function names(manifest: Json, sections: string[], path: string): Set<string> {
  const found = new Set<string>();
  for (const section of sections) {
    const value = manifest[section];
    if (value === undefined) continue;
    if (!isObject(value) || Object.values(value).some((spec) => typeof spec !== "string"))
      throw new CutwaterError("VALIDATION", `${path}: ${section} must map names to versions`);
    for (const name of Object.keys(value)) found.add(name);
  }
  return found;
}

function read(files: Files, path: string): Json {
  const value = strictJson(files.get(path) ?? Buffer.alloc(0), path, MAX_BYTES);
  if (!isObject(value)) throw new CutwaterError("VALIDATION", `${path} must be an object`);
  return value;
}

const manifests = (files: Files) =>
  [...files.keys()].filter((path) => baseName(path) === "package.json").sort();

/** The lockfile entry of a manifest must name the same packages, or the lockfile is out of date. */
function lockProblem(head: Files, path: string, wanted: Set<string>, sections: string[]) {
  for (let dir = folder(path); ; dir = folder(dir)) {
    const lockPath = dir === "" ? "package-lock.json" : `${dir}/package-lock.json`;
    if (head.has(lockPath)) {
      const { packages } = read(head, lockPath);
      if (!isObject(packages))
        return {
          status: "UNSUPPORTED" as const,
          why: `${lockPath} has the old format, without "packages"`,
        };
      const own = folder(path);
      const entry = packages[own === dir ? "" : own.slice(dir === "" ? 0 : dir.length + 1)];
      // A package below a lockfile that is not one of its workspaces has no entry there.
      if (!isObject(entry))
        return own === dir
          ? { status: "UNKNOWN" as const, why: `${lockPath} has no root entry` }
          : null;
      const locked = names(entry, sections, lockPath);
      const same = locked.size === wanted.size && [...wanted].every((name) => locked.has(name));
      return same
        ? null
        : { status: "UNKNOWN" as const, why: `${lockPath} does not match ${path}` };
    }
    if (dir === "") return null;
  }
}

export function checkDependencies(rule: DependencyRule, base: Files, head: Files): RuleResult {
  const answer = (status: RuleStatus, evidence: string[]): RuleResult => ({
    ruleId: rule.id,
    ...{ status, evidence },
  });
  try {
    const foreign = [...head.keys()].filter((path) => FOREIGN_LOCKS.includes(baseName(path)));
    if (foreign.length > 0)
      return answer("UNSUPPORTED", [`${foreign.join(", ")}: only npm lockfiles can be checked`]);
    const sections = sectionsOf(rule);
    const before = manifests(base);
    const gone = before.filter((path) => !head.has(path)).map((path) => read(base, path));
    const added: string[] = [];
    const unsure: { status: RuleStatus; why: string }[] = [];
    for (const path of manifests(head)) {
      const manifest = read(head, path);
      const wanted = names(manifest, sections, path);
      let known = new Set<string>();
      if (base.has(path)) known = names(read(base, path), sections, path);
      else {
        // A moved package keeps its dependencies, but only when it is clear which one moved.
        const same = gone.filter(
          (old) => typeof old.name === "string" && old.name === manifest.name,
        );
        if (same.length === 1 && same[0]) known = names(same[0], sections, path);
      }
      for (const name of wanted)
        if (!known.has(name)) added.push(`${path} adds ${JSON.stringify(name)}`);
      const problem = lockProblem(head, path, wanted, sections);
      if (problem) unsure.push(problem);
    }
    if (added.length > 0) return answer("BLOCKED", added.sort());
    const worst = unsure.find((entry) => entry.status === "UNSUPPORTED") ?? unsure[0];
    if (worst) return answer(worst.status, [...new Set(unsure.map((entry) => entry.why))]);
    return answer("PASS", [`${manifests(head).length} package.json files compared`]);
  } catch (error) {
    if (!(error instanceof CutwaterError)) throw error;
    return answer("UNKNOWN", [error.message]);
  }
}
