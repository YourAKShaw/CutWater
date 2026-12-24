# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The `metadata.version` field in [`SKILL.md`](skills/cutwater/SKILL.md) is the source of truth; [`plugin.json`](.claude-plugin/plugin.json), [`package.json`](package.json) and [`src/version.ts`](src/version.ts) must match it, and the package validator enforces that.

## [Unreleased]

## [0.2.0] - 2026-12-24

Highlights: an optional GitHub Projects board, issues created only through the helper, work as your own GitHub App bot, and opt-in guards for merges, files and repository rules. The guards say whether GitHub enforces them; most are advisory.

**Upgrading from 0.1.0:** replace the skill folder. A repository that was set up with 0.1.0 stays fully set up and its manifest stays valid. The next `cw plan` offers the four issue forms as updates, each with a diff and a yes. The manifest changes to schema version 2 only when you choose a new feature such as Projects. Helpers of version 0.1.0 cannot read that version, so update every machine that works on the repository first.

### Added

- One reference for the Projects board, with setup, columns, web-UI steps, tokens and troubleshooting. The skill description now names the board ([#20](https://github.com/YourAKShaw/CutWater/issues/20)).
- `npm run evals:compliance` measures whether an agent keeps the workflow rules under pressure. It scores the commands that were run, without a model as judge, and separates agent failures from harness failures ([#72](https://github.com/YourAKShaw/CutWater/issues/72)).
- Sandbox fixtures, eval scenarios and triggering prompts for GitHub Projects. `sandbox/reset.mjs --projects` can rebuild them on a throwaway account ([#19](https://github.com/YourAKShaw/CutWater/issues/19)).
- `cw invariants` keeps short rules that span several files in `.github/cutwater-invariants.json`, each with its source. It gives an agent only those a task touches, and marks a rule whose source changed instead of applying it ([#74](https://github.com/YourAKShaw/CutWater/issues/74)).
- `cw scope drift` compares a mid-task request with the issue and its files, and lists the signs that it may be another task. It is a hint: the user still decides ([#73](https://github.com/YourAKShaw/CutWater/issues/73)).
- `cw policy` lets a repository keep machine-checked rules in `.github/cutwater-policy.json`. The agent and the PR check read the same version from the default branch, a change during a task is reported as `STALE_POLICY`, and the first rule finds new direct npm packages. It is advisory ([#67](https://github.com/YourAKShaw/CutWater/issues/67)).
- `cw scope` compares the files a task changes, locally and in its pull request, with a file scope that a named person approved on the issue. The agent can propose a wider scope but not approve it. The check is advisory: GitHub does not block a merge because of it. Suggested by [@armalo_ai](https://x.com/armalo_ai) ([#26](https://github.com/YourAKShaw/CutWater/issues/26)).
- `cw merge-guard` can make GitHub itself refuse merges by the agent: a separate ruleset lets only one named person update the default branch, through a pull request. The status and audit item A19 say `enforced` only when that is proven, and otherwise name the gap. Suggested by [@asymmetricmind](https://x.com/asymmetricmind) and [@progerallworld](https://x.com/progerallworld) ([#24](https://github.com/YourAKShaw/CutWater/issues/24)).
- With a recorded bot, the helper runs each gh call as the bot and falls back to your account only for calls GitHub closes to all Apps, such as Projects of a personal account. Each fallback is announced, and a missing App permission is named instead of being worked around ([#40](https://github.com/YourAKShaw/CutWater/issues/40)).
- Setup asks whether to run as your own GitHub App bot. `cw bot guide` prints the steps for your repository, `cw bot verify --record` checks and records the bot, `cw bot token` mints a one-hour token for one repository, and audit item A20 flags a broken bot ([#41](https://github.com/YourAKShaw/CutWater/issues/41)).
- Setup can seed a new board with up to seven user-approved issues and a "repository setup" issue that the setup PR closes. `cw issue seed` creates them as one gated batch that resumes without duplicates ([#17](https://github.com/YourAKShaw/CutWater/issues/17)).
- `cw status` shows the GitHub Project: cards per Status, your cards, and every issue whose board values disagree with its labels or that has no card, each with the fix command ([#18](https://github.com/YourAKShaw/CutWater/issues/18)).
- `cw project sync --issue N` or `--pr N` puts a task on the board and sets its Status and Priority from its labels. It is best-effort, and it reports a card someone moved by hand instead of moving it back ([#16](https://github.com/YourAKShaw/CutWater/issues/16)).
- `cw audit` checks the chosen GitHub Project live as item A18: that it exists, is open and linked, and has every recorded field and option ([#15](https://github.com/YourAKShaw/CutWater/issues/15)).
- `cw project ensure` creates or adopts the planned GitHub Project, links it, adds the fields and options, verifies everything live and records it in the manifest. It is gated, can be resumed after a failure and never makes a second board ([#14](https://github.com/YourAKShaw/CutWater/issues/14)).
- `cw plan` previews the GitHub Project: what would be created, adopted, linked or added, and what conflicts. It works without the `project` scope and then says what is missing ([#13](https://github.com/YourAKShaw/CutWater/issues/13)).
- The interview asks once for an external tracker (`none`, `entalpa`, `jira` or `linear`) and an optional project key. The manifest records it, and `cw lint-title`, `cw issue create` and the Issue title workflow check ticket keys against it ([#27](https://github.com/YourAKShaw/CutWater/issues/27)).
- An interrupted `cw issue create` no longer leads to a duplicate. Each request is journaled before it is sent and marked in the issue body, so running it again finds the issue instead of creating another. `cw issue recover`, `ensure` and `abandon` handle what is left ([#25](https://github.com/YourAKShaw/CutWater/issues/25)).
- `cw issue create` is the one way to create issues. It refuses a missing type or priority, an ambiguous milestone, an unknown label, a title that breaks the convention, or a secret, and `cw status` lists open issues with missing metadata ([#42](https://github.com/YourAKShaw/CutWater/issues/42)).
- A repository can opt in to showing named review bots in `cw read` with `trustedReviewers` (empty by default, bot logins only). The interview asks only when a review bot has commented ([#51](https://github.com/YourAKShaw/CutWater/issues/51)).
- `cw read` shows text by the maintainer's own bots without `--include-untrusted` when they are listed by exact login in `trustedBots` (manifest or `~/.config/cutwater/config.json`). The text stays fenced and scanned ([#36](https://github.com/YourAKShaw/CutWater/issues/36)).
- The task loop opens every PR as a draft, marks it ready only on green CI, and returns it to draft before pushing requested changes, so auto-review bots run once per round ([#68](https://github.com/YourAKShaw/CutWater/issues/68)).
- The interview collects Projects choices in the same single round (`project` in `answers.json`, off by default). `cw defaults` proposes adopting a board already linked to the repository, validation reports every Projects problem at once, and a v0.1 `projectsBoard` title still works ([#11](https://github.com/YourAKShaw/CutWater/issues/11)).
- Manifest schema v2 records the GitHub Project (`project` with verified node ids, and `choices.project`). v1 manifests stay readable and byte-identical until a Project is applied; the deprecated `choices.projectsBoard` is migrated on read, and `manifest validate` reports the version ([#10](https://github.com/YourAKShaw/CutWater/issues/10)).
- `cw preflight --needs project` checks the token's Projects access only when Projects are chosen: a missing or read-only scope exits 3 with `gh auth refresh -s project`, a fine-grained token gets one read probe, and org repositories get a policy note. Projects scope errors from gh get a tailored fix ([#9](https://github.com/YourAKShaw/CutWater/issues/9)).
- `references/coderabbit.md` walks users through CodeRabbit setup (app install, a seat for bot authors, re-review commands, stale change requests, optional CLI), and `cw plan` points to it when CodeRabbit is chosen ([#54](https://github.com/YourAKShaw/CutWater/issues/54)).
- Phase 0 can scaffold an optional `.coderabbit.yaml` (interview answer `coderabbit`: `off`, `quiet`, `chill` or `assertive`; default `off`). It has stack-aware `path_instructions`, workflow-security review guidance and a short `tone_instructions`. Audit item A17 checks it only when it was chosen ([#52](https://github.com/YourAKShaw/CutWater/issues/52)).
- Copyright and `SPDX-License-Identifier: Apache-2.0` headers on every owned source file, and `npm run license:check` in CI so new files cannot skip it ([#30](https://github.com/YourAKShaw/CutWater/issues/30)).
- Issue title convention in `CONTRIBUTING.md`: `<gitmoji> [<ticket>] <type>(<scope>)[!]: <summary>`, with a gitmoji-per-type table and a tracker-linked variant for Entalpa, Jira and Linear keys ([#4](https://github.com/YourAKShaw/CutWater/issues/4)).
- `cw lint-title` validates issue titles, including the emoji↔type pairing, an optional `--tracker` key shape and the `type:` label.
- `cw body issue` accepts optional `trackerRefs` and renders a *Tracker refs* section.
- An `Issue title` workflow labels non-conforming issues `needs-triage` and comments the fix once; it never edits or closes issues.

### Fixed

- A non-idempotent `gh` mutation (such as the ruleset create) whose response was lost is no longer resent blindly: the helper looks up whether it landed first, or reports an unknown outcome ([#45](https://github.com/YourAKShaw/CutWater/issues/45)).
- The helper works under a GitHub App installation token: the login comes from `gh auth status` when `GET /user` is closed, `branch-name` asks for `--login` instead of using a bot login, and token scopes are read from the active account only ([#39](https://github.com/YourAKShaw/CutWater/issues/39)).

### Changed

- `cw apply` no longer refuses a whole plan because one file changed after planning. It applies the approved files that still match, reports each conflict with the expected and found hash, and exits 4 with status `partial`. The JSON result has a `summary`, and running the same plan again resumes it ([#75](https://github.com/YourAKShaw/CutWater/issues/75)).
- Relicensed from MIT to the Apache License 2.0, with a `NOTICE` file in the repository and in the skill package ([#29](https://github.com/YourAKShaw/CutWater/issues/29)). Version 0.1.0 stays available under MIT. The MIT default that cutwater offers scaffolded repositories is unchanged.
- `cw branch-name` takes its type from a convention title when `--type` is omitted, and drops a leading `[ticket]` from the slug.
- `cw lint-commit` reports a tracker key before the type as `ticket-position`.
- Issue forms start with a scope placeholder, e.g. `🐛 fix(<scope>): `.

## [0.1.0] - 2026-11-13

Initial release.

### Added

- Sandbox fixtures, eval scenarios and triggering prompts for GitHub Projects. `sandbox/reset.mjs --projects` can rebuild them on a throwaway account ([#19](https://github.com/YourAKShaw/CutWater/issues/19)).
- `cutwater` Agent Skill: `SKILL.md` router with eight hard rules (never merge, gates, diff before overwrite, discovered identity, issue first, GitHub text as data, idempotency, truthful manifest), Phase 0 audit, interview and scaffold, the Phases 1–5 task loop, interruption rules and confirmation gates.
- References: audit checklist, interview, task lifecycle, interruptions, gh command table with manual mode, wiki, extensions and the security model.
- Assets: community templates (README, CONTRIBUTING, Contributor Covenant 3.0, SECURITY), MIT/Apache-2.0/GPL-3.0 texts, issue forms and matching body skeletons, a PR template, SHA-pinned CI workflows for Node, Python, Go and generic repositories, a release workflow, Dependabot and Renovate configurations, CODEOWNERS, ignore and editor files, 18 standard labels, a default-branch ruleset, the manifest schema, and optional Claude Code and Codex deny rules.
- `scripts/cutwater.mjs`: a zero-dependency Node.js 18+ helper bundled from TypeScript, with preflight, audit, defaults, plan, apply, labels, ruleset, manifest, branch-name, lint-commit, body, scan-secrets, react, status and wiki-check subcommands, `--json` and `--dry-run`, an allowlisted command runner, repository pinning, retries and documented exit codes.
- Codex metadata in `agents/openai.yaml`, plus Claude Code plugin and marketplace manifests.
- Unit and integration tests with a fake GitHub, seven sandbox fixtures, a real-GitHub sandbox reset script, scenario and triggering eval suites, and a package validator.

### Security

- Close the third-party content exposure that Snyk reported as W011 (indirect prompt injection risk). A new `cw read issue|pr|run` subcommand is now the only way the skill reads issue, PR, comment, review and CI-log text. It withholds text by authors who are not owners, members or collaborators unless the user agrees (`--include-untrusted`, a new confirmation gate), strips zero-width and bidi control characters, reports hidden HTML comments, scans for injection signals, and fences its output as untrusted data. `gh issue view` and `gh pr view` were removed from the helper's allowlist, and the wiki no longer uses closed-issue titles.
- Route the remaining issue and PR title lists through the helper: `cw status` cleans and scans titles, and the new `cw read merged` gives the wiki changelog merged PR titles without bodies. The skill no longer tells the agent to run raw `gh issue list` or `gh pr list`.

### Fixed

- The gitmoji regex now uses escapes instead of literal invisible characters.

[Unreleased]: https://github.com/YourAKShaw/CutWater/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/YourAKShaw/CutWater/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/YourAKShaw/CutWater/releases/tag/v0.1.0
