# ADR 0014: a merge guard that GitHub enforces

**Status:** accepted (2026-12-24), not yet proven on a real repository

**Context.** "The agent never merges" was a rule in the skill, an allowlist in the helper and an optional client deny list. An agent that ignores all three can still merge if its credential may write contents: GitHub's merge endpoint needs only `Contents: write`, and there is no permission for "may push branches but not merge". Requiring reviews does not help either, because after approval anybody with write access can press merge.

Reported by [@asymmetricmind](https://x.com/asymmetricmind) and [@progerallworld](https://x.com/progerallworld).

## Decision

An opt-in second ruleset, `cutwater-human-merge-guard`, on `~DEFAULT_BRANCH`:

```json
{ "rules": [{ "type": "update", "parameters": { "update_allows_fetch_and_merge": false } }],
  "bypass_actors": [{ "actor_type": "User", "actor_id": 1, "bypass_mode": "pull_request" }] }
```

1. **`update`** lets only bypass actors change the branch. One named person is the only bypass actor, and only through a pull request.
2. **It is separate from the baseline ruleset** ([ADR 0008](0008-rulesets.md)). A bypass applies to a whole ruleset, so in one combined ruleset the person would also bypass the pull request rule.
3. **The agent must be another account.** Two tokens of one account are the same principal to GitHub, so `plan` refuses them.
4. **The status is judged with the agent's credential.** GitHub returns `current_user_can_bypass` for the caller, and shows `bypass_actors` only to accounts that can edit the ruleset. The second fact reveals an agent that could remove the guard.
5. **`enforced` needs all of this at once:** the recorded ruleset is live and unedited (GitHub's `updated_at`), the agent is a different account, cannot bypass, cannot edit rulesets, the person's gh login is not on the same machine, and a person has recorded a refused merge. Otherwise it is `advisory`, `drifted`, `unknown` or `unavailable`, with the reason.
6. **The helper never attempts a merge**, not even to test the guard. A person runs that test on a disposable repository and records the link. Any edit of the ruleset voids the record.

## What was checked

| Claim | Evidence |
| :--- | :--- |
| `User` is a bypass actor type; `pull_request` is a bypass mode for branch rulesets | GitHub's published OpenAPI description, read 2026-12-24 |
| `update`: "Only allow users with bypass permission to update matching refs" | same |
| `current_user_can_bypass`, and `bypass_actors` hidden without write access | same |
| GitHub refuses the agent's merge and accepts the person's | **not run** on real GitHub; modelled in the fake only |
| Behavior on organization repositories and on each plan | **not run** |

## Alternatives

- **A token that cannot merge:** does not exist; see Context.
- **One required review:** decides whether a pull request may be merged, not by whom.
- **A repository role as bypass actor:** would include every administrator, possibly the agent.

## Consequences

- Every other account is refused too: other maintainers, deploy bots, GitHub Actions, Dependabot auto-merge. The plan says so.
- The guard cannot restrain an agent that holds the person's own credential.
- Recovery: the person deletes the ruleset in Settings → Rules → Rulesets.
