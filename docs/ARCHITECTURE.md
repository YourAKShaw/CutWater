# Architecture

## Contents

- [Repository layout](#repository-layout)
- [Progressive disclosure](#progressive-disclosure)
- [The helper](#the-helper)
- [Setup data flow](#setup-data-flow)
- [Idempotency](#idempotency)
- [Safety layers](#safety-layers)
- [Decisions](#decisions)

## Repository layout

```text
CutWater/
├── skills/cutwater/              # The shipped Agent Skill (what users install)
│   ├── SKILL.md                  # Router: hard rules, phase flow, helper usage (≤ 300 lines)
│   ├── LICENSE                   # Apache-2.0, travels with the skill
│   ├── NOTICE                    # Attribution notice (Apache-2.0 §4(d))
│   ├── agents/openai.yaml        # Codex UI metadata and invocation policy
│   ├── references/               # Loaded on demand, each linked from SKILL.md, never from each other
│   ├── assets/                   # Templates, labels, ruleset, manifest schema, client deny rules
│   └── scripts/cutwater.mjs      # Bundled zero-dependency helper (generated)
├── src/                          # TypeScript source of the helper
├── test/                         # node:test unit tests, fake GitHub, integration tests
├── sandbox/                      # Repository-state fixtures and the real-GitHub reset script
├── evals/                        # Scenario and triggering evals, baseline protocol
├── scripts/                      # build, package validator, eval tooling
├── docs/                         # This documentation and the ADRs
├── .claude-plugin/               # Claude Code plugin and marketplace manifests
└── .github/                      # CI, release, issue forms, PR template, contributing, support
```

## Progressive disclosure

| Tier | Loaded | Contents | Budget |
| :--- | :--- | :--- | :--- |
| 1 | Always, at startup | `name` and `description` | ≤ 1,024 characters (553 today) |
| 2 | When the skill activates | `SKILL.md` body | ≤ 300 lines and ~5,000 tokens (145 lines, ~2,500 tokens today) |
| 3 | When a phase needs it | One reference file | Files over 100 lines start with a Contents section |
| — | Never read | `scripts/cutwater.mjs` | Executed; only its output enters the context |

References never link to each other, because agents sometimes preview files partially and nested links lead to incomplete reads. The package validator enforces every one of these limits.

## The helper

`src/` is bundled by esbuild into `skills/cutwater/scripts/cutwater.mjs`: one ESM file for Node.js 18+, with no dependencies.

| Module | Responsibility |
| :--- | :--- |
| `lib/exec.ts` | The only place processes start: argument arrays and no shell, the allowlist, repository pinning, dry-run, retries, call logging |
| `lib/errors.ts` | Typed errors (`AUTH`, `SCOPE`, `NOT_FOUND`, `RATE_LIMIT`, `CONFLICT`, `VALIDATION`, …), remediation lines, exit codes |
| `lib/preflight.ts` | git state, gh auth and scopes, login discovery, repository resolution |
| `lib/audit.ts` | Items A1–A20, org defaults, classification |
| `lib/answers.ts`, `lib/detect.ts` | Interview defaults, validation, stack profiles, template variables |
| `lib/templates.ts` | The strict template renderer and asset lookup |
| `lib/plan.ts` | Render and compare every file: create, skip, update or conflict, with diffs |
| `lib/apply.ts` | Gated application, compare-and-set, label sync, verification, manifest last |
| `lib/manifest.ts` | Manifest schema validation and building |
| `lib/labels.ts`, `lib/ruleset.ts` | Label diffing and upserts; ruleset lookup, comparison, POST or PUT |
| `lib/commitlint.ts`, `lib/branch.ts` | Conventional Commit linting; branch names |
| `lib/body.ts`, `lib/secrets.ts` | Issue and PR bodies; the secret scanner |
| `lib/read.ts` | The only reader of GitHub text: author-trust gating, invisible-character stripping, injection signals, fencing, CI-log tails, merged PR titles and the title cleaner used by `cw status` |
| `lib/trust.ts`, `lib/botlist.ts` | Which bots `cw read` trusts, from the manifest and the user-level config; login validation |
| `lib/issue.ts` | Issue creation with required type, priority and milestone; the missing-metadata check |
| `lib/project.ts` | GitHub Projects: the wanted board, the live board and the entries between them ([ADR 0010](adr/0010-github-projects.md)) |
| `lib/sync.ts` | Labels → board Status and Priority, one way, with the drift guard |
| `lib/bot.ts` | The user's GitHub App: guide, live check and one-repository tokens; the only direct network calls ([ADR 0012](adr/0012-bot-identity.md)) |
| `lib/identity.ts` | Which account runs each gh call: the table, the fallback line and the permission fix ([ADR 0013](adr/0013-identity-per-action.md)) |
| `lib/mergeguard.ts` | The human-only merge guard: plan, apply, and a status judged as the agent ([ADR 0014](adr/0014-human-merge-guard.md)) |
| `lib/pathrules.ts` | The path grammar and the list of sensitive files |
| `lib/changedpaths.ts` | Every path that differs from the base, read-only |
| `lib/scopepolicy.ts` | The file scope of an issue and the comments that approve it |
| `lib/scopecheck.ts` | The verdict for local changes and for a pull request ([ADR 0015](adr/0015-file-scope-guard.md)) |
| `lib/policy.ts` | The repository policy: strict parsing, the snapshot, guidance and rule changes |
| `lib/dependencies.ts` | The rule that finds new direct npm packages; pure |
| `lib/policycheck.ts` | The verdict for local changes and pull requests, and the record per task ([ADR 0016](adr/0016-policy-snapshot.md)) |
| `lib/drift.ts` | The hint that a mid-task request may be another task: words and paths only, never a decision |
| `lib/invariants.ts` | Repository invariants: format, choice for a task, and doubts about outdated ones ([ADR 0017](adr/0017-repository-invariants.md)) |
| `lib/seed.ts` | The approved first batch of issues: checked together, created with stable keys |
| `lib/board.ts` | The board section of `cw status`: counts, your cards, drift from labels |
| `lib/graphql.ts` | The only GraphQL documents that may be sent, each with its pin check |
| `lib/intent.ts` | Crash-safe issue creation: the journal, the marker and recovery ([ADR 0011](adr/0011-crash-safe-issue-creation.md)) |
| `lib/github.ts` | Reactions, status, wiki check |
| `cli.ts` | Subcommands, `--json` and human output, exit codes |

Exit codes: 0 ok, 1 usage or validation, 2 needs confirmation, 3 auth or scope, 4 conflict, 5 remote error.

## Setup data flow

```mermaid
flowchart LR
    P[preflight] --> A[audit]
    A -->|fully set up| R[report, zero writes]
    A -->|partial or not| D[defaults]
    D --> I[one-round interview]
    I --> J[answers.json]
    J --> PL[plan]
    PL --> U{gated entries?}
    U -->|yes| Y[show diffs, ask per file]
    Y --> AP[apply --yes ids]
    U -->|no| AP
    AP --> M[verify, then write manifest]
    M --> PR{Projects chosen?}
    PR -->|yes| E["project ensure (gated), manifest last"]
    E --> C[commit: direct or setup PR]
    PR -->|no| C
    C --> RS[ruleset ensure, gated]
    RS --> A2[audit again]
```

## Idempotency

- `plan` compares the EOL-normalised SHA-256 of each rendered file with the file on disk. Identical files are `skip`, so a second run on a set-up repository has no create, update or conflict entries.
- Labels are diffed by name, color and description, and only differences are upserted with `--force`.
- The manifest's `updatedAt` changes only when its content changes, so a no-op run leaves it byte-identical.
- The ruleset is looked up by name or by its `~DEFAULT_BRANCH` target, and compared semantically before any POST or PUT.
- `apply` checks each file on its own, immediately before writing it (compare-and-set). A file that changed after planning is a `conflict`: it is left alone and reported with the expected and the found hash, while every other approved file still applies. The result is `partial` (exit 4), and the manifest is not written until a plan completes.
- Running the same plan again is safe. Files already in place are `already-current`, and a file edited since the first run is a new conflict, never overwritten. Approval is per file and is checked first, so a partial run never widens it.
- `project ensure` looks the board up by its recorded id or title, plans only what is missing, and writes the ids to the manifest after a live check. gh creates a second board for a repeated `create`, so a create is never retried without a new lookup.

**Concurrency limits.** Setup files are local; `apply` does not use GitHub's contents API. A create uses an exclusive link, so it can never replace a file that appeared meanwhile. An update re-checks the hash and then renames, which leaves a window of microseconds that no portable file API closes. Hashes ignore line endings, so a change of line endings alone is not a conflict.

The integration tests run setup twice through the real bundle and assert zero API mutations and a byte-identical manifest on the second run.

## Safety layers

1. **Instructions** in `SKILL.md` and `references/security.md`: the hard rules, gates, and GitHub text treated as data.
2. **Helper enforcement:** the allowlist (no merge, no push, no shell, no raw issue or PR reads), `cw read` (non-collaborator text withheld by default, injection signals, fenced output), cleaned and scanned titles in `cw status` and `cw read merged`, repository pinning, Projects pinned to the repository owner with no delete verb, gated `apply` and `ruleset ensure`, compare-and-set, and secret-scanned bodies.
3. **Optional client rules:** Claude Code deny rules and Codex prefix rules in `assets/client-rules/`.
4. **Scaffolded hygiene:** read-only workflow permissions, SHA-pinned actions, no `pull_request_target`, and Dependabot for actions.

## Decisions

The [ADRs](adr/README.md) record the choices and their trade-offs.
