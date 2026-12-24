# ADR 0015: a file scope that a person approves

**Status:** accepted (2026-12-24) for the local check and the advisory pull request check. Strict enforcement is open.

**Context.** An issue describes its scope in prose, and the agent decides on its own whether a change fits. [@armalo_ai](https://x.com/armalo_ai) proposed recording the files a task may touch and comparing them with the pull request. A list that the agent can edit approves nothing, so the source of the approval matters more than the comparison.

## Decision

1. **Default-deny.** Every changed path must match an approved pattern. A rename needs both its paths approved. Tests and lockfiles are not exempt.
2. **A small path grammar:** exact paths, `*` in one segment, `**` as a whole segment, and a fixed first name, so no pattern can grant the whole repository.
3. **Sensitive files need their exact path**, in a separate list: GitHub configuration, agent instructions, code ownership, credentials files, symlinks and submodules.
4. **An approval is an issue comment** with the canonical policy, its SHA-256 and the digest of the revision before it. Its readable text must match its JSON, so nobody approves something other than what they read.
5. **The approver is checked by numeric account id**, from the manifest on the default branch. Comments by bots or through an App never count.
6. **An edited approval stops everything.** A bot with `Issues: write` can edit other people's comments, and GitHub does not tell the API who edited one.
7. **The PR check judges what GitHub has:** the full file list, file modes from the git trees, and the commits and approval read again at the end. Any gap gives `UNKNOWN` or `STALE`, never `PASS`.
8. **The issue number comes from the branch name or `--issue`**, not from the PR text.

## Levels, and what exists

| Level | Exists | Meaning |
| :--- | :--- | :--- |
| Scope tracked | yes | The issue and its log say what changed |
| Locally checked | yes: `cw scope check` | The helper refuses; an agent can skip it |
| Advisory PR check | yes: `cw scope pr-check` | Anyone can run it against the real PR; nothing blocks |
| GitHub-enforced | **no** | Needs a verifier the agent cannot change, publishing a required check |

## Alternatives

- **A scope file in the PR:** the agent would approve itself.
- **A normal `pull_request` workflow as the strict gate:** the PR can change it.
- **`pull_request_target`:** runs trusted code but is easy to misuse; [security.md](../../skills/cutwater/references/security.md) avoids it. It needs its own spike.
- **A verifier App:** the strongest option, and a service to host. Postponed until the local check has proven useful.

## Consequences

- Deleting the newest approval falls back to the revision before it. Only an append-only record kept by a verifier would close this.
- GitHub lists at most 3,000 files of a pull request; larger ones are `UNKNOWN`.
- Repositories without `scopeGuard` are unchanged.
