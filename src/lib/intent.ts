// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

/**
 * Crash-safe issue creation (ADR 0011). GitHub has no idempotency key for
 * issues, so a create whose answer was lost must never simply be sent again.
 *
 *   PREPARED ──(saved first)──► MAY_HAVE_SENT ──► CONFIRMED
 *
 * - Every create belongs to an intent: an id, the frozen request and a
 *   journal entry in the git common directory, written before the request.
 * - The first request already carries a marker naming that intent, so a new
 *   process can find the issue by identity, never by its title.
 * - Once MAY_HAVE_SENT is saved, nothing is ever sent again for that intent:
 *   it is found and adopted, or reported as unknown for the user to resolve.
 *
 * This prevents silent duplicates from one clone. It does not promise
 * exactly-once creation across independent clones or hosts.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { CutwaterError } from "./errors.ts";
import { gh, ghJson, git, type ExecContext } from "./exec.ts";
import { readText, writeTextDurable } from "./fsutil.ts";
import { createIssue, type CreatedIssue, type PreparedIssue } from "./issue.ts";

export type Phase = "PREPARED" | "MAY_HAVE_SENT" | "CONFIRMED" | "ABANDONED";
export type FrozenRequest = Omit<PreparedIssue, "notes">;

export interface IntentRecord {
  schemaVersion: 1;
  repo: string;
  intentId: string;
  /** The stable key the id was derived from, or null for a random id. */
  key: string | null;
  /** Digest of the request without the id: finds a re-run of the same request. */
  contentSha256: string;
  /** Digest of the request with the id: written into the issue's marker. */
  requestSha256: string;
  request: FrozenRequest;
  phase: Phase;
  /** The login the create ran as; a marker by anyone else is not ours. */
  actor: string | null;
  firstAttemptAt: string | null;
  remote: CreatedIssue | null;
}

export type OutcomeStatus =
  | "created"
  | "recovered"
  | "already-confirmed"
  | "not-started"
  | "planned"
  | "unknown"
  | "conflict";

export interface IntentOutcome {
  status: OutcomeStatus;
  repo: string;
  intentId: string;
  phase: Phase;
  issue: CreatedIssue | null;
  evidence: string[];
  safeToCreate: boolean;
  nextAction: string;
}

/** Pages of 100 issues searched before the search counts as incomplete. */
export const MAX_PAGES = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MARKER =
  /<!-- cutwater:issue-intent:v1 repo=([A-Za-z0-9-]+\/[A-Za-z0-9._-]+) id=([0-9a-f-]{36}) request=sha256:([0-9a-f]{64}) -->/g;

const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Fixed field order, LF and sorted labels, so the digest is the same everywhere. */
function canonical(repo: string, request: FrozenRequest): unknown[] {
  return [
    "cutwater-issue-v1",
    repo.toLowerCase(),
    request.title,
    request.body.replace(/\r\n?/g, "\n").trimEnd(),
    [...new Set(request.labels)].sort(),
    request.milestone?.number ?? null,
    request.assignee,
  ];
}

/** The same key always gives the same id, so an interrupted batch finds its issues. */
export function intentIdFor(repo: string, key: string | null): string {
  if (key === null) return randomUUID();
  const hex = sha(["cutwater-intent-v1", repo.toLowerCase(), key]);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

export function newIntent(repo: string, issue: PreparedIssue, key: string | null): IntentRecord {
  const { title, body, labels, milestone, assignee } = issue;
  const request = { title, body, labels, milestone, assignee };
  const intentId = intentIdFor(repo, key);
  return {
    schemaVersion: 1,
    repo,
    intentId,
    key,
    contentSha256: sha(canonical(repo, request)),
    requestSha256: sha([...canonical(repo, request), intentId]),
    request,
    phase: "PREPARED",
    actor: null,
    firstAttemptAt: null,
    remote: null,
  };
}

export function markerFor(intent: IntentRecord): string {
  return `<!-- cutwater:issue-intent:v1 repo=${intent.repo} id=${intent.intentId} request=sha256:${intent.requestSha256} -->`;
}

export interface Marker {
  repo: string;
  id: string;
  request: string;
}

/** The body's one well-formed marker; null when it has none, or more than one. */
export function parseMarker(body: string): Marker | null {
  const found = [...body.matchAll(MARKER)];
  const mentions = body.split("cutwater:issue-intent").length - 1;
  const [match] = found;
  if (match === undefined || found.length !== 1 || mentions !== 1) return null;
  return { repo: match[1] ?? "", id: match[2] ?? "", request: match[3] ?? "" };
}

// ── Journal ────────────────────────────────────────────────────────────────

/** `<git common dir>/cutwater/operations/v1`: shared by worktrees, never committed. */
export async function journalDir(ctx: ExecContext): Promise<string> {
  const result = await git(ctx, ["rev-parse", "--git-common-dir"], { allowFailure: true });
  const dir = result.stdout.trim();
  if (result.code !== 0 || dir === "")
    throw new CutwaterError(
      "USAGE",
      "Issue creation needs a git clone to keep its recovery journal in.",
      undefined,
      "Run it inside the repository's clone.",
    );
  return join(isAbsolute(dir) ? dir : resolve(ctx.cwd, dir), "cutwater", "operations", "v1");
}

const fileFor = (dir: string, repo: string, id: string) =>
  join(dir, `${createHash("sha256").update(`${repo.toLowerCase()}\0${id}`).digest("hex")}.json`);

function parseRecord(text: string, path: string): IntentRecord {
  const broken = (why: string) =>
    new CutwaterError(
      "CONFLICT",
      `The issue journal ${path} ${why}; cutwater will not guess what it did.`,
      undefined,
      "Check GitHub for the issue by hand, then ask the user before removing the file.",
    );
  let value: IntentRecord;
  try {
    value = JSON.parse(text) as IntentRecord;
  } catch {
    throw broken("is not valid JSON");
  }
  if (value?.schemaVersion !== 1) throw broken("has an unknown version");
  const phases: Phase[] = ["PREPARED", "MAY_HAVE_SENT", "CONFIRMED", "ABANDONED"];
  if (
    typeof value.repo !== "string" ||
    !UUID.test(value.intentId ?? "") ||
    !phases.includes(value.phase) ||
    (value.phase === "CONFIRMED" && typeof value.remote?.number !== "number") ||
    value.requestSha256 !== sha([...canonical(value.repo, value.request), value.intentId])
  )
    throw broken("is damaged or was edited");
  return value;
}

export function loadIntent(dir: string, repo: string, id: string): IntentRecord | null {
  const path = fileFor(dir, repo, id);
  const text = readText(path);
  return text === null ? null : parseRecord(text, path);
}

export function listIntents(dir: string, repo: string): IntentRecord[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .map((name) => parseRecord(readFileSync(join(dir, name), "utf8"), join(dir, name)))
    .filter((record) => sameRepo(record.repo, repo));
}

function save(dir: string, record: IntentRecord): void {
  writeTextDurable(
    fileFor(dir, record.repo, record.intentId),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One process per intent on this host. A lock whose owner died is taken over
 * by an atomic rename; the journal, not the lock, decides whether to send.
 */
async function withLock<T>(path: string, what: string, work: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const mine = JSON.stringify({ pid: process.pid, host: hostname() });
  const busy = (who: string) =>
    new CutwaterError(
      "CONFLICT",
      `${what} is in use by ${who}.`,
      undefined,
      "Wait for the other run to finish, then run `issue recover`.",
    );
  const take = () => {
    const fd = openSync(path, "wx", 0o600);
    writeSync(fd, mine);
    closeSync(fd);
  };
  try {
    take();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const held = readText(path) ?? "";
    const owner = lockOwner(held);
    if (owner === null || owner.host !== hostname() || alive(owner.pid))
      throw busy(owner === null ? "an unreadable lock" : `process ${owner.pid} on ${owner.host}`);
    const stale = `${path}.${process.pid}.stale`;
    try {
      renameSync(path, stale);
    } catch {
      throw busy("another run that is recovering it");
    }
    const taken = readText(stale) ?? "";
    if (taken !== held) {
      // Someone replaced the lock between the read and the rename: give it back.
      try {
        linkSync(stale, path);
      } finally {
        rmSync(stale, { force: true });
      }
      throw busy("another run");
    }
    rmSync(stale, { force: true });
    try {
      take();
    } catch {
      throw busy("another run");
    }
  }
  try {
    return await work();
  } finally {
    if (readText(path) === mine) rmSync(path, { force: true });
  }
}

const lockIntent = <T>(dir: string, record: IntentRecord, work: () => Promise<T>) =>
  withLock(`${fileFor(dir, record.repo, record.intentId)}.lock`, `Intent ${record.intentId}`, work);

function lockOwner(text: string): { pid: number; host: string } | null {
  try {
    const value = JSON.parse(text) as { pid?: unknown; host?: unknown };
    return typeof value.pid === "number" && typeof value.host === "string"
      ? { pid: value.pid, host: value.host }
      : null;
  } catch {
    return null;
  }
}

// ── Reconciliation (read-only) ─────────────────────────────────────────────

interface RestIssueRow {
  number: number;
  node_id: string;
  html_url: string;
  body?: string | null;
  state?: string;
  user?: { login?: string } | null;
  pull_request?: unknown;
}

const NEXT = {
  use: "Use this issue number for the branch and the pull request.",
  start: "Nothing was sent. Run `issue ensure --intent <id>` to create it.",
  unknown:
    "Look for the issue on GitHub, then run `issue recover --intent <id>` again. Never create it again by hand or by title. If the user confirms it does not exist, `issue abandon` releases the request.",
  conflict: "Show the user the evidence and let them decide; cutwater changes nothing here.",
};

function outcome(
  record: IntentRecord,
  status: OutcomeStatus,
  evidence: string[],
  issue: CreatedIssue | null = record.remote,
): IntentOutcome {
  const nextAction =
    status === "unknown"
      ? NEXT.unknown
      : status === "conflict"
        ? NEXT.conflict
        : status === "not-started" || status === "planned"
          ? NEXT.start
          : NEXT.use;
  return {
    status,
    repo: record.repo,
    intentId: record.intentId,
    phase: record.phase,
    issue,
    evidence,
    safeToCreate: status === "not-started" || status === "planned",
    nextAction,
  };
}

const reason = (error: unknown) => (error as Error).message.split("\n")[0] ?? "";

/** Search every issue, open and closed, for this intent's marker. */
async function search(
  ctx: ExecContext,
  record: IntentRecord,
): Promise<{ complete: boolean; why: string; rows: RestIssueRow[] }> {
  const rows: RestIssueRow[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    let batch: RestIssueRow[];
    try {
      batch = await ghJson<RestIssueRow[]>(ctx, [
        "api",
        `repos/${record.repo}/issues?state=all&sort=created&direction=desc&per_page=100&page=${page}`,
      ]);
    } catch (error) {
      return { complete: false, why: `page ${page} could not be read: ${reason(error)}`, rows };
    }
    if (!Array.isArray(batch)) return { complete: false, why: `page ${page} was not a list`, rows };
    rows.push(
      ...batch.filter((row) => !row.pull_request && (row.body ?? "").includes(record.intentId)),
    );
    if (batch.length < 100) return { complete: true, why: "", rows };
  }
  return { complete: false, why: `only the newest ${MAX_PAGES * 100} were read`, rows };
}

const summary = (row: RestIssueRow): CreatedIssue => ({
  number: row.number,
  nodeId: row.node_id,
  url: row.html_url,
});

/** Find the intent's issue on GitHub. Null when a complete search finds none. */
async function find(ctx: ExecContext, record: IntentRecord): Promise<IntentOutcome | null> {
  const { complete, why, rows } = await search(ctx, record);
  const [row] = rows;
  if (rows.length > 1)
    return outcome(record, "conflict", [
      `${rows.length} issues carry intent ${record.intentId}: ${rows.map((r) => r.html_url).join(", ")}`,
    ]);
  if (row !== undefined) {
    const marker = parseMarker(row.body ?? "");
    const at = row.html_url;
    if (marker === null)
      return outcome(record, "conflict", [`${at} mentions the intent, but its marker is damaged`]);
    if (!sameRepo(marker.repo, record.repo) || marker.id !== record.intentId)
      return outcome(record, "conflict", [`${at} carries the marker of another request`]);
    if (marker.request !== record.requestSha256)
      return outcome(record, "conflict", [`${at} was created from a different request`]);
    if (record.actor !== null && row.user?.login !== record.actor)
      return outcome(record, "conflict", [
        `${at} was opened by @${row.user?.login ?? "ghost"}, not @${record.actor}`,
      ]);
    if (!complete)
      return outcome(record, "unknown", [`${at} matches, but the search is incomplete: ${why}`]);
    return outcome(
      record,
      "recovered",
      [`${at} carries the exact marker${row.state === "closed" ? " and is closed" : ""}`],
      summary(row),
    );
  }
  if (!complete) return outcome(record, "unknown", [`The search is incomplete: ${why}`]);
  return null;
}

/** A confirmed issue is checked by its node id; people may edit its body freely. */
async function verifyConfirmed(ctx: ExecContext, record: IntentRecord): Promise<IntentOutcome> {
  const known = record.remote as CreatedIssue;
  const result = await gh(ctx, ["api", `repos/${record.repo}/issues/${known.number}`], {
    allowFailure: true,
  });
  if (result.code !== 0)
    return outcome(record, "unknown", [
      `#${known.number} was confirmed earlier but cannot be read now: ${result.stderr.trim().split("\n")[0]}`,
    ]);
  const row = JSON.parse(result.stdout) as RestIssueRow;
  if (row.node_id !== known.nodeId)
    return outcome(record, "conflict", [`#${known.number} is no longer the issue cutwater made`]);
  return outcome(record, "already-confirmed", [
    `#${known.number} exists${row.state === "closed" ? " and is closed; it was not reopened" : ""}`,
  ]);
}

/** Read-only: what happened to this intent. Never writes, not even the journal. */
export async function recoverIntent(
  ctx: ExecContext,
  record: IntentRecord,
): Promise<IntentOutcome> {
  if (record.phase === "CONFIRMED") return verifyConfirmed(ctx, record);
  if (record.phase === "ABANDONED")
    return outcome(record, "conflict", ["The user abandoned this intent."]);
  const found = await find(ctx, record);
  if (found !== null) return found;
  if (record.phase === "PREPARED")
    return outcome(record, "not-started", ["The journal shows that no request was sent."]);
  return outcome(record, "unknown", [
    "The request may have reached GitHub.",
    "No issue carries its marker, which does not prove that none was created.",
  ]);
}

// ── Creation ───────────────────────────────────────────────────────────────

/** GitHub answered and refused, so nothing was created. */
const REFUSED = new Set([400, 401, 403, 404, 410, 422]);

/**
 * Make sure the intent's issue exists: adopt it if it does, create it only if
 * nothing was ever sent, and otherwise stop.
 */
export async function ensureIntent(
  ctx: ExecContext,
  dir: string,
  wanted: IntentRecord,
  opts: { actor: string; now: string },
): Promise<IntentOutcome> {
  if (ctx.dryRun) {
    const known = loadIntent(dir, wanted.repo, wanted.intentId);
    if (known !== null && known.phase !== "PREPARED") return recoverIntent(ctx, known);
    await createIssue(ctx, wanted.repo, withMarker(wanted));
    return outcome(wanted, "planned", ["Dry run: nothing was sent or saved."]);
  }
  return lockIntent(dir, wanted, async () => {
    const stored = loadIntent(dir, wanted.repo, wanted.intentId);
    if (stored !== null && stored.requestSha256 !== wanted.requestSha256)
      return outcome(stored, "conflict", [
        `Intent ${stored.intentId} was approved with a different title, body, labels, milestone or assignee.`,
      ]);
    const record = stored ?? wanted;
    if (stored === null) save(dir, record);

    // A random id nobody has sent yet cannot be on GitHub. A keyed id can be,
    // when the journal of an earlier run was lost.
    if (record.phase !== "PREPARED" || record.key !== null) {
      const seen = await recoverIntent(ctx, record);
      if (seen.status === "recovered") return confirm(dir, record, seen);
      if (seen.status !== "not-started") return seen;
    }

    const sent: IntentRecord = {
      ...record,
      phase: "MAY_HAVE_SENT",
      actor: opts.actor,
      firstAttemptAt: opts.now,
    };
    save(dir, sent);
    let created: CreatedIssue | null;
    try {
      created = await createIssue(ctx, record.repo, withMarker(record));
    } catch (error) {
      const details = (error instanceof CutwaterError ? error.details : undefined) as
        { status?: number | null; unknownOutcome?: boolean } | undefined;
      const refused =
        error instanceof CutwaterError &&
        details?.unknownOutcome !== true &&
        (error.code === "FORBIDDEN" || REFUSED.has(details?.status ?? 0));
      if (refused) {
        save(dir, record);
        throw error;
      }
      const seen = await recoverIntent(ctx, sent);
      if (seen.status === "recovered") return confirm(dir, sent, seen);
      return { ...seen, evidence: [reason(error), ...seen.evidence] };
    }
    if (created === null) return outcome(sent, "unknown", ["No answer from GitHub."]);
    return confirm(
      dir,
      sent,
      outcome(sent, "created", ["GitHub returned the new issue."], created),
    );
  });
}

function withMarker(record: IntentRecord): PreparedIssue {
  const { request } = record;
  return { ...request, body: `${request.body.trimEnd()}\n\n${markerFor(record)}\n`, notes: [] };
}

function confirm(dir: string, record: IntentRecord, seen: IntentOutcome): IntentOutcome {
  save(dir, { ...record, phase: "CONFIRMED", remote: seen.issue });
  return { ...seen, phase: "CONFIRMED" };
}

/**
 * The intent for a request: the one already in the journal if this exact
 * request was made before, so a re-run after a crash cannot start a second.
 */
function intentForRequest(
  dir: string,
  repo: string,
  issue: PreparedIssue,
  opts: { key: string | null; forceNew: boolean },
): IntentRecord {
  const fresh = newIntent(repo, issue, opts.key);
  if (opts.key !== null || opts.forceNew) return fresh;
  const same = listIntents(dir, repo).filter(
    (record) =>
      record.key === null &&
      record.phase !== "ABANDONED" &&
      record.contentSha256 === fresh.contentSha256,
  );
  return same.find((record) => record.phase === "MAY_HAVE_SENT") ?? same[0] ?? fresh;
}

/** Create the issue for a request, or resume the intent that already covers it. */
export async function ensureRequest(
  ctx: ExecContext,
  dir: string,
  repo: string,
  issue: PreparedIssue,
  opts: { actor: string; now: string; key: string | null; forceNew: boolean },
): Promise<IntentOutcome> {
  const run = () => ensureIntent(ctx, dir, intentForRequest(dir, repo, issue, opts), opts);
  if (ctx.dryRun || opts.key !== null || opts.forceNew) return run();
  // Two runs of the same request must not each pick a fresh id.
  const { contentSha256 } = newIntent(repo, issue, null);
  return withLock(join(dir, `${contentSha256}.request.lock`), "This request", run);
}

/** The user decided that an unknown create never landed. Only ever on their yes. */
export async function abandonIntent(dir: string, record: IntentRecord): Promise<void> {
  if (record.phase === "CONFIRMED")
    throw new CutwaterError("CONFLICT", `#${record.remote?.number} exists, so nothing to abandon.`);
  await lockIntent(dir, record, async () => save(dir, { ...record, phase: "ABANDONED" }));
}
