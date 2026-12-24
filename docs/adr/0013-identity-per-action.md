# ADR 0013: the bot by default, the user per action

**Status:** accepted (2026-12-24)

**Context.** With a bot set up ([ADR 0012](0012-bot-identity.md)), its actions must run as the bot. GitHub closes a few actions to every App, above all Projects owned by a personal account. Stopping there would block Projects for most users. Switching the whole session to the user would hide who did what.

## Decision

The helper resolves the account for **each gh call** from one table (`src/lib/identity.ts`):

| Action | Account |
| :--- | :--- |
| Issues, labels, reactions, pull requests, repository, CI runs, rulesets | bot |
| Projects owned by an organization | bot |
| Projects owned by a personal account | **user**: Apps have only an organization permission |
| Creating a repository | **user**: an App is not installed on a repository that does not exist |

1. **Only GitHub's limits cause a fallback.** If the App merely lacks a permission, the call fails and names it. Running it as the user would hide the gap.
2. **A fallback covers one call.** The user's stored gh login is used by clearing `GH_TOKEN` for that process. The next call runs as the bot again.
3. **Every fallback is announced once per run and action**, on stderr: `👤 Running as <login>: bots can't <action> (<doc>)`. The agent repeats it in the PR body's `identity` list or in an issue comment.
4. **It applies only when the manifest records `identity: "bot"`.** Otherwise gh's own login is used, as before.
5. **A machine without the App settings stops.** `CUTWATER_IDENTITY=user` lets a person choose their own account there. The helper never chooses it for them.

## Consequences

- Each run of the helper as a bot makes two extra calls to mint a token, unless `GH_TOKEN` already holds an installation token.
- `git push` and `gh` calls that the agent makes itself are outside the helper; [security.md](../../skills/cutwater/references/security.md) tells the agent how to run them as the bot.
