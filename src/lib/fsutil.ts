// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, posix } from "node:path";

/** Convert CRLF and lone CR line endings to LF. Hashes are always taken after this. */
export function normalizeEol(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** SHA-256 of the EOL-normalised text, so CRLF checkouts hash like LF ones. */
export function sha256(text: string): string {
  return createHash("sha256").update(normalizeEol(text), "utf8").digest("hex");
}

export function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/** Write via a temporary file and rename, creating parent directories. */
export function writeTextAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.cutwater-${process.pid}.tmp`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, path);
}

/** Hash of a file as compare-and-set sees it; null when it does not exist. */
export function identityOf(path: string): string | null {
  const text = readText(path);
  return text === null ? null : sha256(text);
}

/**
 * Write `text` only if the file still has the identity `expected` (null: it
 * must not exist). The new content is prepared first and the identity checked
 * last, right before the switch. A create can never replace a file, because
 * linking fails if the path exists. For an update a tiny window remains
 * between the check and the rename: no portable file API closes it.
 * Returns the identity found when it does not match, or true when written.
 */
export function writeIfUnchanged(
  path: string,
  text: string,
  expected: string | null,
): true | { observed: string | null } {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.cutwater-${process.pid}.tmp`;
  writeFileSync(tmp, text, "utf8");
  try {
    const observed = identityOf(path);
    if (observed !== expected) return { observed };
    if (expected !== null) {
      renameSync(tmp, path);
      return true;
    }
    try {
      createExclusive(tmp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return { observed: identityOf(path) };
    }
    return true;
  } finally {
    rmSync(tmp, { force: true });
  }
}

function createExclusive(from: string, to: string): void {
  try {
    linkSync(from, to);
  } catch (error) {
    // Some filesystems have no hard links; an exclusive copy still refuses to overwrite.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    copyFileSync(from, to, constants.COPYFILE_EXCL);
  }
}

/**
 * Atomic write that survives a crash right after it returns: the file and its
 * directory are flushed. Private to the user (0600). Throws when it cannot.
 */
export function writeTextDurable(path: string, text: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  // Windows cannot open a directory to flush it; the rename is journaled there.
  if (process.platform === "win32") return;
  const handle = openSync(dir, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

/**
 * Find the first existing file among `dirs` whose name matches `name`
 * (case-insensitive). Returns a repo-relative POSIX path or null.
 */
export function findFile(root: string, dirs: string[], name: RegExp): string | null {
  for (const dir of dirs) {
    const abs = dir === "" ? root : join(root, dir);
    for (const entry of listDir(abs).sort()) {
      if (name.test(entry) && isFile(join(abs, entry))) {
        return dir === "" ? entry : posix.join(dir, entry);
      }
    }
  }
  return null;
}

/**
 * Line ending to write for a repo-relative path, from `.gitattributes`.
 * Supports the common `* text eol=crlf` and `*.ext eol=crlf` forms; the last
 * matching line wins, as in git. Defaults to LF.
 */
export function eolFor(root: string, relPath: string): "\n" | "\r\n" {
  const attrs = readText(join(root, ".gitattributes"));
  if (attrs === null) return "\n";
  const base = posix.basename(relPath);
  let eol: "\n" | "\r\n" = "\n";
  for (const raw of normalizeEol(attrs).split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [pattern, ...attributes] = line.split(/\s+/);
    if (pattern === undefined || !globMatch(pattern, pattern.includes("/") ? relPath : base))
      continue;
    for (const attribute of attributes) {
      if (attribute === "eol=crlf") eol = "\r\n";
      if (attribute === "eol=lf" || attribute === "-text" || attribute === "binary") eol = "\n";
    }
  }
  return eol;
}

function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp(
    `^${pattern
      .replace(/^\//, "")
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*\*/g, "\uffff")
      .replace(/\*/g, "[^/]*")
      .replace(/\?/g, "[^/]")
      .replace(/\uffff/g, ".*")}$`,
  );
  return re.test(value);
}

export function withEol(text: string, eol: "\n" | "\r\n"): string {
  const lf = normalizeEol(text);
  return eol === "\n" ? lf : lf.replace(/\n/g, "\r\n");
}

export { existsSync };
