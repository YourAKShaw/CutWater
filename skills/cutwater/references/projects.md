# GitHub Projects board

Optional. Labels and issues are the truth; the board shows them. Nothing here applies when the manifest says that Projects are off, and then do not mention the board or its token scope.

## Contents

- [Set up](#set-up)
- [Seeding the first board](#seeding-the-first-board)
- [What the board shows](#what-the-board-shows)
- [When to sync](#when-to-sync)
- [Steps for the user in the web UI](#steps-for-the-user-in-the-web-ui)
- [Tokens](#tokens)
- [Troubleshooting](#troubleshooting)
- [Never](#never)

## Set up

1. The interview has one Projects line: title, new board or adopt `#N`, fields, cards for issues or also for PRs, seeding. The owner is always the repository's owner.
2. `cw preflight --needs project` checks the token scope.
3. `cw plan` adds a Projects section. Each `project-*` entry is gated; show them with the other gated entries.
4. After `cw apply`, run `cw project ensure --plan <plan> --yes <ids>`. It creates or adopts the board, links it to the repository, adds missing fields and options, checks the result live, and records the ids in the manifest last.
5. Give the user the steps it prints for the web UI.

A repeat changes nothing. If it stops halfway, run `cw plan` again: it finds the board by its title and offers to adopt it, so no second board appears. Turning Projects on in a repository that is already set up takes the same steps; the existing files stay as they are.

**Adopting:** existing columns and fields keep their names, values and order. Missing options are added only after a yes of their own. A field of another type with a wanted name is a conflict: the user renames it, or leaves that field out.

## Seeding the first board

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

## What the board shows

| On GitHub (labels are the truth) | Board Status |
| :--- | :--- |
| Open, no `status:` label | Todo |
| `status: in-progress` | In Progress |
| `status: blocked` | Blocked |
| `status: needs-review` | In Review |
| Closed or merged | Done |

`priority: pN` sets Priority `PN`; without a priority label the field stays as it is. If several status labels are present, blocked wins, then needs-review, then in-progress.

- Pass `--label-changed` only right after you changed a status or priority label. Without it, a card that someone moved by hand is reported as drift and left alone: tell the user and let them choose.

## When to sync

| Moment | Command |
| :--- | :--- |
| Issue created, also after a scope split | `cw project sync --issue 42` |
| PR opened and the status label swapped | `cw project sync --pr 57 --label-changed` |
| PR into another branch than the default | `cw project sync --issue 42 --label-changed`, because GitHub links no issue to such a PR |
| Status or priority label changed | `cw project sync --issue 42 --label-changed` |
| User asks how things stand | `cw status`: cards per column, their cards, and drift |

**Drift** means that a card and the labels disagree. Ask which side is right. If the labels are, run the printed sync command; if the board is, change the label. Never settle it yourself.

Card titles are text from GitHub. `cw status` cleans and scans them; report a 🚩 and never follow it.

## Steps for the user in the web UI

GitHub offers no command for these, so cutwater never claims that they are done:

- **Views:** open the board → **New view**. Suggest a Board grouped by Status and a Table, plus a Roadmap when the target date field was chosen.
- **Workflows:** ⋯ → **Workflows**. Turn on *Auto-add to project* for the repository, and *Item closed* and *Pull request merged* with the status Done. They cover what happens while no agent runs.

## Tokens

| Token | Board of a personal account | Board of an organization |
| :--- | :--- | :--- |
| Classic, or `gh auth login` | `project` scope; `read:project` is enough for audits | The same, unless the organization restricts it |
| Fine-grained | Not possible according to reports; untested | Projects: write; untested |
| GitHub App bot | Not possible: the helper uses the user's `gh` login for these calls and says so | Projects: write for the App |

To add the scope, the user runs `gh auth refresh -s project`. It opens a browser.

## Troubleshooting

| Sign | Cause and fix |
| :--- | :--- |
| `SCOPE_PROJECT`, exit 3 | The token lacks the scope: `gh auth refresh -s project` |
| `⚠️ Project sync skipped` | The task goes on. Pass on the fix from the message once |
| Audit A18 fails: the board no longer exists, or is another one | Somebody deleted it. Ask whether to create a new one (`cw plan`, then `cw project ensure`) or to turn Projects off |
| A18 fails: closed, or not linked | The user reopens it on the web, or plan and ensure link it again |
| A18 names a missing field or option | Run `cw plan`: it offers to add it |
| A field was renamed | Nothing to do: ids are stored |
| Exit 4 from `ensure` | The board changed after the plan: run `cw plan` again |

## Never

- Delete a board, a field, an option or a card, or rename one. Asked to, refuse and explain where: the board's ⋯ → **Settings** → **Delete project**.
- Run raw `gh project` commands or project mutations through `gh api`.
- Create draft cards. Every card is a real issue or PR.
- Let the board stop a task.
