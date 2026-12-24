# Architecture decision records

| ADR | Decision |
| :--- | :--- |
| [0001](0001-one-skill.md) | One skill with phase references, not a suite of skills |
| [0002](0002-node-bundled-helper.md) | A bundled zero-dependency Node.js helper, written in TypeScript |
| [0003](0003-portable-frontmatter.md) | Spec-only frontmatter, with client extensions in side files |
| [0004](0004-agent-composed-issue-bodies.md) | The agent composes issue bodies; YAML forms are for humans |
| [0005](0005-committed-manifest.md) | A committed manifest at `.github/cutwater.json` |
| [0006](0006-custom-branch-naming.md) | Custom branch naming instead of `gh issue develop` |
| [0007](0007-mainstream-defaults.md) | Dependabot, Contributor Covenant 3.0, MIT and private visibility by default |
| [0008](0008-rulesets.md) | Rulesets instead of classic branch protection |
| [0009](0009-name.md) | The skill is named `cutwater` |
| [0010](0010-github-projects.md) | Opt-in GitHub Projects as a one-way projection of labels |
| [0011](0011-crash-safe-issue-creation.md) | Crash-safe issue creation through journaled intents |
| [0012](0012-bot-identity.md) | The agent acts as a GitHub App bot of the user's own |
| [0013](0013-identity-per-action.md) | The bot by default; the user only for calls GitHub closes to Apps |
| [0014](0014-human-merge-guard.md) | Only a named person can update the default branch, enforced by GitHub |
| [0015](0015-file-scope-guard.md) | Changed files are compared with a file scope that a person approved |
| [0016](0016-policy-snapshot.md) | Agent and PR check read one policy from the default branch |
| [0017](0017-repository-invariants.md) | Rules that span files are written by people, with a source |
