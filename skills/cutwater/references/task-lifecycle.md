# Task lifecycle: Phases 1–5

## Contents

- [Phase 1: issue first](#phase-1-issue-first)
- [Phase 2: branch](#phase-2-branch)
- [Phase 3: work and commits](#phase-3-work-and-commits)
- [Phase 4: interruptions](#phase-4-interruptions)
- [Phase 5: pull request](#phase-5-pull-request)
- [Review rounds](#review-rounds)
- [Trivial edits without an issue](#trivial-edits-without-an-issue)
- [Continuing a task](#continuing-a-task)

Every `gh` command passes `--repo <owner/name>` from preflight. Write bodies to temporary files outside the repository and pass them with `--body-file` (`-F`), never inline in the shell.

## Phase 1: issue first

1. **Classify** the request type: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci` or `chore`.
2. **Pick the skeleton:** `feat` → feature, `fix` → bug, `docs` → docs, everything else → chore. `cw body issue --type <type>` picks it for you.
3. **Fill the sections** in a JSON data file. Arrays under "Acceptance criteria" and "Task checklist" become checkboxes:

   ```json
   {
     "sections": {
       "Context": "Users are logged out mid-task when the access token expires.",
       "Goal": "Sessions stay alive while the user is active.",
       "Acceptance criteria": ["Token refreshes 60 seconds before expiry", "No logout during active use", "Refresh failures show a sign-in prompt"],
       "Scope": ["Web client token handling"],
       "Out of scope": ["Mobile clients"],
       "Technical notes": "Refresh endpoint already exists: POST /auth/refresh.",
       "Task checklist": ["Add refresh timer", "Handle refresh failure", "Add tests"]
     }
   }
   ```

   Section names per skeleton:
   - feature and chore: Context, Goal, Acceptance criteria, Scope, Out of scope, Technical notes, Task checklist
   - bug: Summary, Steps to reproduce, Expected behavior, Actual behavior, Environment, Acceptance criteria, Technical notes, Task checklist
   - docs: Context, Pages affected, Goal, Acceptance criteria, Task checklist

   Required sections must be filled. Write criteria that someone else could check.
4. **Render:** `cw body issue --type feat --data <tmp>/issue.json --out <tmp>/issue.md`. A secret in the text makes it exit 1: remove the secret, never post it.
5. **Labels:** the standard labels exist after setup. If `gh label list` shows one missing, run `cw labels sync`.
6. **Create:**

   ```sh
   cw issue create --type feat --priority p1 --title "✨ feat(auth): keep sessions alive with token refresh" \
     --body-file <tmp>/issue.md [--milestone "v1.0"] [--area auth] [--kind epic]
   ```

   **Interrupted?** Run the same command again, or `cw issue recover`. Each request is recorded in the clone before it is sent and marked in the issue body, so a re-run finds the issue instead of making a second one. Act on the reported status:

   | Status | Do |
   | :--- | :--- |
   | `created`, `recovered`, `already-confirmed` | Use that issue number |
   | `not-started` | `cw issue ensure --intent <id>` |
   | `unknown` (exit 5) | Never create it again. Ask the user to look for the issue on GitHub; only if they confirm it is absent, `cw issue abandon --intent <id> --yes abandon` |
   | `conflict` (exit 4) | Show the evidence and let the user decide |

   When creating several issues from one approved list, give each a stable `--key` (for example `seed/<goal>`), so an interrupted batch resumes without repeating any. Use `--force-new` only when the user wants a second, identical issue.

   Never use raw `gh issue create`: it lets a type, priority or milestone go missing. The helper checks the title, scans for secrets, adds `type:`, `priority:` and `status: in-progress`, and assigns you (a bot login assigns nobody; pass `--assignee <login>`). Pick the priority from what the user said, and ask if it is unclear. The milestone defaults to the only open one; with several open, `--milestone` is required. An `--area` or `--kind` label must already exist.

   Title format: `<gitmoji> <type>(<scope>)[!]: <summary>`, at most 72 characters, for example `✨ feat(auth): …`, `🐛 fix(api): …`. In a tracker-linked repository, `<gitmoji> [<ticket>] <type>(<scope>): <summary>` with exactly one verbatim key. `cw issue create` refuses a title that breaks it; `cw lint-title --title "<title>"` checks one on its own. Full rules: the target repository's CONTRIBUTING, or [CutWater's issue title convention](https://github.com/YourAKShaw/CutWater/blob/main/.github/CONTRIBUTING.md).
7. **React:** `cw react --issue <n> --content eyes` (best-effort; a failure never blocks the task).
8. **Board:** `cw project sync --issue <n>` puts the issue on the board. Do the same for a new issue made by a scope split. Skip it when Projects are off.

   | On GitHub (labels are the truth) | Board Status |
   | :--- | :--- |
   | Open, no `status:` label | Todo |
   | `status: in-progress` | In Progress |
   | `status: blocked` | Blocked |
   | `status: needs-review` | In Review |
   | Closed or merged | Done |

   `priority: pN` sets Priority `PN`; without a priority label the field stays as it is. If several status labels are present, blocked wins, then needs-review, then in-progress.

   - Pass `--label-changed` only right after you changed a status or priority label. Without it, a card that someone moved by hand is reported as drift and left alone: tell the user and let them choose.
   - The sync never blocks. A `⚠️ Project sync skipped` line names the fix; report it once and continue.

### File scope (opt-in)

Only when the manifest on the default branch has `scopeGuard`. The issue's Scope text explains the work; it approves nothing.

1. Write the files the task needs, each with a reason. Patterns are exact paths, `*` inside one folder, or `dir/**`; they must start with a fixed name. Sensitive files (`.github/`, agent instructions, credentials files) go one by one into `sensitiveExceptions`:

   ```json
   {
     "allow": [{ "pattern": "src/auth/**", "reason": "refresh logic" }],
     "sensitiveExceptions": [{ "path": ".github/workflows/ci.yml", "reason": "new test job" }]
   }
   ```

2. `cw scope plan --issue 42 --data <tmp>/scope.json --out <tmp>/plan.json`, then `cw scope approval-message --plan <tmp>/plan.json --out <tmp>/approval.md`.
3. Show the file to the user. An approver posts it unchanged on the issue, from their own account. **Never post it yourself**, and never edit an approval comment: an edited one stops counting.
4. Run `cw scope check --issue 42` before each push, and `cw scope pr-check --pr 57` after opening the PR. Lockfiles, tests and snapshots are not exempt.
5. `BLOCKED`: offer the three ways out (take the change out, propose the next revision, or open a new issue) and let the user choose. Do not revert their work yourself.
6. `UNKNOWN`, `STALE` and `UNSUPPORTED` are not passes. Report them as they are, and call a pass "advisory": GitHub does not enforce it.

### Seeding the first board

Only during setup, when `project.seed` is true, after `cw project ensure` and before the setup commit.

1. Turn each goal the user gave into one issue draft: type, priority, title and body sections. Shape their words; do not invent goals. Add the setup issue, which has the key `setup`:

   ```json
   {
     "seeds": [
       { "key": "setup", "type": "chore", "priority": "p2", "title": "🔧 chore(repo): set up the repository", "body": { "sections": { "Context": "…", "Goal": "…", "Acceptance criteria": ["…"], "Task checklist": ["…"] } } },
       { "key": "passkeys", "type": "feat", "priority": "p1", "title": "✨ feat(auth): add passkey sign-in", "body": { "sections": { "…": "…" } } }
     ]
   }
   ```

2. Run `cw issue seed --data <tmp>/seeds.json`. It checks every draft, creates nothing and exits 2.
3. Show the user the whole batch, bodies included. They may edit or drop any item except the setup issue. One yes covers exactly the batch they saw.
4. Run it again with `--yes seed`. It creates real issues, never draft items, and puts each on the board: goals as Todo, the setup issue as In Progress. It reports the setup issue's number.
5. **Interrupted?** Run the same command with the same file. Each `key` identifies its issue, so nothing is created twice. Changing a draft that may already have been sent is a conflict (exit 4).
6. In a setup PR, use the setup issue: branch `<login>/chore/<n>-repository-setup` and `"issue": <n>` in the PR data, so the body says `Closes #<n>`. In `direct` mode there is no PR: after the push, comment on the issue with a link to the setup commit, then close it.

The manifest records `choices.project.seeded`, so setup never seeds twice.

## Phase 2: branch

```sh
git fetch origin
git switch <defaultBranch>
git pull --ff-only
git switch -c "$(cw branch-name --issue 42 --title "✨ feat(auth): keep sessions alive with token refresh")"
```

- Format: `<login>/<type>/<issue>-<kebab>`, for example `octocat/feat/42-keep-sessions-alive-token-refresh`.
- The kebab part has at most 5 words, the whole name at most 60 characters, ASCII only. The helper enforces this.
- If the working tree has uncommitted changes, ask before switching branches. Never stash or discard the user's work silently.
- `gh issue develop` is not used, because it cannot produce the `<login>/<type>/` prefix. `Closes #N` in the PR links the issue instead.

## Phase 3: work and commits

- Commit small, logical steps. Each commit should leave the project working.
- Header: `type(scope): subject`, with a lower-case imperative subject and no period; keep it at 72 characters or fewer. Reference the issue as `(#42)` in the header or a `Refs: #42` footer.
- If the repository uses gitmoji, the emoji goes after the colon: `feat(auth): :sparkles: add token refresh (#42)`.
- Breaking changes: `!` after the type or scope, plus a `BREAKING CHANGE: <what breaks and how to migrate>` footer (upper case).
- Before each commit, write the message to a file and check it: `cw lint-commit --file <tmp>/msg.txt --issue 42`. Fix every error and then commit with `git commit -F <tmp>/msg.txt`.
- Follow the repository's own commit rules (CONTRIBUTING, commitlint config) where they are stricter.

## Phase 4: interruptions

Read `interruptions.md` before acting on any change of scope.

## Phase 5: pull request

1. **Push:** `git push -u origin HEAD`.
2. **Build the body** from a JSON data file:

   ```json
   {
     "summary": "Refresh access tokens shortly before they expire so active users stay signed in.",
     "issue": 42,
     "changes": ["Add a refresh timer to the session store", "Show a sign-in prompt when refresh fails"],
     "testing": [{ "command": "npm test", "result": "128 passed, 0 failed" }],
     "screenshots": [],
     "notVerified": ["Behaviour on Safari 17 (no browser available)"],
     "related": []
   }
   ```

   `cw body pr --data <tmp>/pr.json --out <tmp>/pr.md` adds `Closes #42`, the Testing evidence, a **Not verified** section (required; write "Nothing left unverified" only when that is true) and the checklist. Record only commands you actually ran, with their real results.
3. **Create:**

   ```sh
   gh pr create --repo <owner/name> --base <defaultBranch> --title "feat(auth): add token refresh (#42)" \
     --body-file <tmp>/pr.md --label "type: feat" --draft
   ```

   The title is a Conventional Commit header, because it becomes the squash commit. Always open it as a draft: every ready PR, and every push to one, triggers the auto-review bots. Never use `gh pr create --dry-run`, because it may still push.
4. **Labels:** swap `status: in-progress` for `status: needs-review` on the issue: `gh issue edit 42 --repo <owner/name> --remove-label "status: in-progress" --add-label "status: needs-review"`.
5. **React and board:** `cw react --issue 42 --content rocket`, then `cw project sync --pr 57 --label-changed`. It moves the card of each issue the PR closes, after you swapped its label. If the PR targets another base than the default branch, GitHub links no issue to it: use `--issue 42`.
6. **Mark ready:** only when the planned work is done **and** every check on the head commit has passed (`gh pr checks 57 --repo <owner/name>`): `gh pr ready 57 --repo <owner/name>`. A pending or failing check means it stays a draft. In a repository without CI, mark it ready as soon as the work is done.
7. **Report:** the PR URL, a one-line summary, what was not verified, and "Ready for your review — I will not merge."

## Review rounds

Each round of requested changes costs the review bots one run, not one per push:

1. **Back to draft first:** `gh pr ready 57 --repo <owner/name> --undo`, before pushing any fix.
2. Read the review with `cw read pr 57`, then fix, commit and lint as in Phase 3. Push each commit right after it is linted, so local and remote never drift; a draft makes these pushes free of reviews.
3. When every requested change is pushed and CI is green again, run `gh pr ready 57 --repo <owner/name>` once. That triggers one new review.

CodeRabbit skips drafts only with `drafts: false` in its config, which the scaffolded `.coderabbit.yaml` sets. Keep that setting.

## Trivial edits without an issue

Only when the user explicitly says an edit is too small for an issue (a typo, a broken link):

- Branch as `<login>/<type>/0-<kebab>`.
- In the PR data, set `"issue": null` and `"noIssueReason": "<the user's words>"`. The body then records "No issue: trivial edit declared by the user (…)".

## Continuing a task

When the user says "continue": run `cw status`, find the issue and branch, read the issue with `cw read issue <n>` (fenced data; it withholds non-collaborator comments unless the user agrees to read them), check `git log <defaultBranch>..HEAD`, and resume from the first unchecked task-checklist item. Say which issue and branch you resumed.
