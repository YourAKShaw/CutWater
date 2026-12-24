# ADR 0016: one policy snapshot for the agent and the check

**Status:** accepted (2026-12-24) for the local and advisory checks. Strict enforcement is open.

**Context.** Rules such as "no new dependencies" live in prompts, which an agent can forget, and in CI scripts, which can say something else. Nobody can tell afterwards which version of a rule applied to a task.

## Decision

1. **One file, `.github/cutwater-policy.json`, read from the default branch** at a named commit. The copy in a branch or PR is never used, so a PR cannot change its own rules. It is separate from the setup manifest, which records what was applied.
2. **A snapshot is a commit and the SHA-256 of the exact bytes.** New commits with the same bytes are the same policy. A formatting change is a new one; that costs a refresh and avoids any judgment.
3. **Strict parsing.** Unknown fields, unknown rules and duplicate keys are errors. Skipping a rule would report a pass that nobody checked.
4. **The agent's text is generated** from the parsed snapshot, so it cannot drift from the check.
5. **A task pins its snapshot** in the git common directory. If the policy changes, checks answer `STALE_POLICY` until a person has seen the difference. A refresh adds an event; the first pin stays.
6. **Revisions only go up.** Changed rules with the same revision, or a lower revision, stop the refresh.
7. **The first rule compares direct npm package names** in all tracked manifests against the merge base, not against the tip of the base branch, which would blame a PR for other people's changes.
8. **The PR check re-reads the policy and the PR at the end.** Data that cannot be read gives `UNKNOWN`.

## Not enforced, and why

GitHub blocks a merge only for a required check from a source the agent cannot change. That verifier does not exist yet, and a green check does not turn red when the policy changes later. Both need experiments on a disposable repository. Until then every result says "local" or "advisory". This shares its open question with [ADR 0015](0015-file-scope-guard.md), and one verifier should serve both.

## Rejected

- **Rules only in prompts or agent files:** cannot be checked.
- **Reading the PR's own policy:** the author would judge themselves.
- **Reading always the newest policy without a pin:** nobody could tell which rules guided the earlier work.
- **Rules as scripts:** would run repository code with the checker's rights.
