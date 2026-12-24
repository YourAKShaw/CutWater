// Copyright 2026 Ayush Kumar Shaw
// SPDX-License-Identifier: Apache-2.0

import type { Runner } from "../../src/lib/exec.ts";

export interface FakeLabel {
  name: string;
  color: string;
  description: string;
}

export interface FakeRepo {
  visibility: string;
  defaultBranch: string;
  hasWikiEnabled: boolean;
  wikiInitialized: boolean;
  isEmpty: boolean;
  isInOrganization?: boolean;
  linkedProjects?: { number: number; title: string; closed?: boolean; owner?: { login: string } }[];
  labels: FakeLabel[];
  rulesets: Record<string, unknown>[];
  reactions: { issue: number; content: string }[];
  issues: Record<string, unknown>[];
  /** Open milestones. */
  milestones?: { number: number; title: string }[];
  pulls: Record<string, unknown>[];
  threads: Record<
    string,
    {
      issue: Record<string, unknown>;
      comments?: Record<string, unknown>[];
      reviews?: Record<string, unknown>[];
      reviewComments?: Record<string, unknown>[];
    }
  >;
  runLogs: Record<string, string>;
  /** Files on the default branch, for the contents API. */
  contents?: Record<string, string>;
  /** Comments by issue number, as the REST API returns them. */
  issueComments?: Record<string, unknown[]>;
  /** Pull requests for the REST API; `heads` are the head commits of successive reads. */
  pullData?: Record<
    string,
    { ref: string; heads: string[]; files: Record<string, unknown>[]; count?: number }
  >;
  tree?: { path: string; mode: string }[];
  truncated?: boolean;
  /** Files by commit, for the trees and blobs APIs. */
  trees?: Record<string, Record<string, string>>;
  /** Head commit of the default branch. */
  commit?: string;
}

export interface FakeProjectField {
  id: string;
  name: string;
  dataType: "TEXT" | "SINGLE_SELECT" | "DATE" | "NUMBER";
  options: { id: string; name: string }[];
}

export interface FakeProjectItem {
  id: string;
  /** The issue or pull request URL. */
  contentUrl: string;
  /** Field id → option id (single select) or the value. */
  fieldValues: Record<string, string | number>;
}

export interface FakeProject {
  number: number;
  id: string;
  title: string;
  closed: boolean;
  public?: boolean;
  readme?: string;
  shortDescription?: string;
  linkedRepos: string[];
  fields: FakeProjectField[];
  items: FakeProjectItem[];
}

export interface FakeState {
  /** Kill the process that called gh once a call matching this text has landed. */
  killCaller?: string;
  login: string;
  authenticated: boolean;
  scopes: string[] | null;
  repos: Record<string, FakeRepo>;
  /** Projects (V2) by owner login. */
  projects: Record<string, FakeProject[]>;
  /** Owners that are organisations; any other owner is a user. */
  orgs?: string[];
  orgDotGithub: Record<string, string[]>;
  /** Calls that take effect but return a failure to the client. */
  lostResponses?: { match: string; times: number; stderr?: string }[];
  /** Accounts with a public profile. */
  users?: Record<string, { id: number; type: string }>;
  /** False when the account cannot edit rulesets; missing means it can. */
  admin?: boolean;
  /** Act as a GitHub App installation token: GET /user is refused. */
  appToken?: boolean;
  /** Fail `times` calls whose verb starts with `match`, after letting `skip` through. */
  failures: { match: string; stderr: string; times: number; skip?: number }[];
  nextId: number;
  calls: string[][];
}

export function newState(overrides?: Partial<FakeState>): FakeState;
export function newRepo(overrides?: Partial<FakeRepo>): FakeRepo;
/** GitHub's decision on an update of the default branch. */
export function tryUpdateDefaultBranch(
  state: FakeState,
  repo: string,
  login: string,
  how: { viaPullRequest: boolean },
): { allowed: boolean; by: string | null };
export function handle(
  state: FakeState,
  args: string[],
  opts?: { input?: string; cwd?: string; lossApplied?: boolean },
): { code: number; stdout: string; stderr: string };
export function fakeGithubRunner(state: FakeState, realRunner: Runner): Runner;
