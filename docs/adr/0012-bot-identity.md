# ADR 0012: a GitHub App bot of the user's own

**Status:** accepted (2026-12-24)

**Context.** Actions taken by an agent under the user's own account look like the user's work, and the agent holds everything the user's token can do. A GitHub App gives the agent a separate name, a one-hour token and access to one repository. Creating an App needs the user in the browser.

## Decision

1. **The user creates the App; cutwater guides and checks.** `cw bot guide` prints the steps with a link that fills in GitHub's form. The App manifest flow was rejected: it needs a local web server to receive the key.
2. **Settings are per machine.** `~/.config/cutwater/github-app.json` holds the App id and the path of the key, which must not be readable by other users. The manifest records only the slug, login, installation id and permissions.
3. **`cw bot verify` proves it works**: it signs in as the App, finds the installation for this repository, mints a token, drops it, and compares permissions. It changes nothing on GitHub.
4. **`cw bot token` limits each token to one repository**, whatever the App is installed on. It refuses to print to a terminal.
5. **One exception to "gh does all the network work".** gh cannot sign in as an App, so `src/lib/bot.ts` calls `https://api.github.com` directly. The host is fixed, redirects are refused, and only three endpoints are used.
6. **"No bot" is a recorded choice**: `choices.identity` is `bot` or `user`. Audit item A20 fails for a bot that is chosen but broken. A machine without the settings, such as a teammate's clone, reports `unknown`.

## Consequences

- Which identity runs which action is decided separately ([#40](https://github.com/YourAKShaw/CutWater/issues/40)).
- Only github.com is supported, not GitHub Enterprise Server.
- An App cannot reach a Project owned by a personal account.
