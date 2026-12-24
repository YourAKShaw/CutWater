# Repository policy

Opt-in. A repository has a policy when `.github/cutwater-policy.json` exists **on its default branch**. `cw policy status` shows it. Without it, nothing here applies.

## The file

```json
{
  "schemaVersion": 1,
  "revision": 1,
  "repository": "octocat/demo",
  "rules": [
    {
      "id": "dependencies.no-new-direct",
      "kind": "npm-direct-dependency-names",
      "mode": "deny-additions",
      "includeDevDependencies": true,
      "includeOptionalDependencies": true,
      "includePeerDependencies": true
    }
  ]
}
```

The maintainer changes it through a pull request like any file, and raises `revision` whenever a rule changes. Unknown fields and rules are errors, never ignored. It holds no secrets.

## During a task

1. **Start:** `cw policy pin --issue 42`. It prints the rules. Follow them, and use this text rather than a copy from elsewhere.
2. **Before each push, and before adding a package:** `cw policy check --issue 42`.
3. **After opening the PR:** `cw policy verify-pr --pr 57`. It reads everything from GitHub and trusts nothing the PR says about itself.

| Result | Do this |
| :--- | :--- |
| `PASS` | Continue. Say "advisory check passed", never "enforced" |
| `BLOCKED` | Take the change out, or tell the user that a maintainer has to change the policy first. Editing the policy in your branch does not help |
| `STALE_POLICY` | Stop work that the policy touches. Run `cw policy refresh --issue 42`, show the user what changed, and after a yes add `--yes policy-refresh`. Then check again |
| `UNKNOWN`, `UNSUPPORTED` | Not a pass. Report the reason |
| `NOT_CONFIGURED` | Nothing was checked. Do not call it a pass |

A policy and a file scope are separate: passing one never excuses the other, and an approval of files does not allow a new package.

## What the first rule finds

`npm-direct-dependency-names` compares package names in every tracked `package.json` with the commit the branch started from.

- **Blocked:** a new name in any included section, or in a new workspace, even if another workspace already uses it.
- **Allowed:** version changes, removals, and moving a package to another folder without new names.
- **`UNKNOWN`:** broken JSON, or a `package-lock.json` that does not match.
- **`UNSUPPORTED`:** pnpm, Yarn and Bun lockfiles, and lockfiles in the old npm format.
- **Not found:** new transitive packages, an alias that points an existing name to another package, vendored code, and other languages.

## Limits

The checks run at fixed points and cannot undo what happened in between. The pin is a note on this machine, not proof of what the agent read. GitHub does not block a merge because of either: `--strict` answers `UNENFORCED`.
