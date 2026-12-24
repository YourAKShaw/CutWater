// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  eolFor,
  findFile,
  normalizeEol,
  sha256,
  withEol,
  writeIfUnchanged,
} from "../src/lib/fsutil.ts";
import { tempDir, writeFiles } from "./helpers.ts";

test("hashes CRLF and LF text identically", () => {
  assert.equal(sha256("a\r\nb\r\n"), sha256("a\nb\n"));
  assert.notEqual(sha256("a\nb\n"), sha256("a\nb"));
  assert.equal(normalizeEol("a\rb\r\nc"), "a\nb\nc");
});

test("finds files case-insensitively in priority order", () => {
  const root = tempDir();
  writeFiles(root, { "docs/readme.md": "x", ".github/README.md": "y" });
  assert.equal(findFile(root, ["", ".github", "docs"], /^readme(\.md)?$/i), ".github/README.md");
  assert.equal(findFile(root, [""], /^readme(\.md)?$/i), null);
});

test("respects eol=crlf in .gitattributes", () => {
  const root = tempDir();
  writeFiles(root, { ".gitattributes": "* text=auto\n*.md text eol=crlf\n*.sh eol=lf\n" });
  assert.equal(eolFor(root, "README.md"), "\r\n");
  assert.equal(eolFor(root, "docs/x.md"), "\r\n");
  assert.equal(eolFor(root, "run.sh"), "\n");
  assert.equal(eolFor(join(root, "missing"), "README.md"), "\n");
  assert.equal(withEol("a\nb\n", "\r\n"), "a\r\nb\r\n");
});

test("writeIfUnchanged refuses a file that changed or appeared, and leaves no temporary file", () => {
  const root = tempDir();
  const path = join(root, "a.md");
  assert.equal(writeIfUnchanged(path, "one\n", null), true);
  assert.deepEqual(writeIfUnchanged(path, "two\n", null), { observed: sha256("one\n") });
  assert.deepEqual(writeIfUnchanged(path, "two\n", sha256("other\n")), {
    observed: sha256("one\n"),
  });
  assert.equal(readFileSync(path, "utf8"), "one\n");
  assert.equal(writeIfUnchanged(path, "two\n", sha256("one\n")), true);
  assert.equal(readFileSync(path, "utf8"), "two\n");
  assert.deepEqual(readdirSync(root), ["a.md"]);
});
