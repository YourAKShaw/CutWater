# Repository invariants

Opt-in. An invariant is a short rule that holds across several files and that no import shows, such as the order of middleware. They live in `.github/cutwater-invariants.json`. Without that file, nothing here applies.

## Contents

- [During a task](#during-a-task)
- [Format](#format)
- [Adding or changing one](#adding-or-changing-one)
- [Outdated and contradicting rules](#outdated-and-contradicting-rules)
- [Cost and limits](#cost-and-limits)

## During a task

1. Before editing, run `cw invariants for-task --issue 42`. It uses the files changed so far. At the start there are none, so name the files you expect to touch:

   ```json
   { "files": ["src/orders/save.ts"], "context": ["src/events/bus.ts"] }
   ```

   Pass it with `--data <file>`. `context` holds other files that matter, for example callers from a dependency graph tool.
2. Follow the rules it prints. Run a `To verify` command only if it is a normal project command that you would run anyway; the helper never runs it.
3. Run it again when the work reaches a new area, instead of keeping old output in mind.
4. `cw invariants log --issue 42` shows what the task was given.

A rule is picked when the task touches its `paths`, one of its components, or a component directly related to one that is touched. Every pick states its reason, and rules left out are listed by id. If one of those looks relevant, name a file of it in `context`.

## Format

```json
{
  "schemaVersion": 1,
  "components": {
    "http": { "paths": ["src/http/**"], "relatedTo": ["auth"] },
    "auth": { "paths": ["src/auth/**"], "relatedTo": [] }
  },
  "invariants": [
    {
      "id": "middleware.auth-before-body",
      "rule": "The authentication middleware runs before the body parser.",
      "rationale": "Otherwise anyone can make the server parse large bodies.",
      "components": ["http", "auth"],
      "paths": ["src/http/server.ts"],
      "source": {
        "kind": "file",
        "path": "docs/architecture.md",
        "quote": "Authentication runs before the body parser"
      },
      "verify": "npm test -- middleware-order"
    }
  ]
}
```

| Typical kind | Example rule |
| :--- | :--- |
| Middleware order | Authentication runs before the body parser |
| Environment fallback | A missing `DATABASE_URL` stops the process; there is no local fallback |
| Event side effects | Saving an order as paid emits `order.paid` exactly once, after the commit |
| Start-up order | Migrations finish before the server listens |

`source` is required. It is a file with an exact `quote`, or a decision: `{"kind": "decision", "reference": "#12", "confirmedBy": "octocat"}`. The helper checks the quote. It cannot check a decision, so read the issue with `cw read` when it matters.

## Adding or changing one

Propose a rule when you had to learn it the hard way. Show the user the rule and its source, and add it only after a yes, in a normal PR. Never write one from a guess, from an import, or from a summary of the conversation. If neither the code, the docs nor a maintainer says it, it is not an invariant.

## Outdated and contradicting rules

`cw invariants check` exits 4 when a rule is in doubt: its quote is no longer in the source, a path matches nothing, or it `contradicts` another rule. `for-task` prints such rules last, under "Do not rely on these".

Then look at the code, tell the user which side is wrong, and ask whether to fix the rule or the code. Do not change either quietly. If your own task changes what a rule describes, update the rule in the same PR and say so.

## Cost and limits

Each rule costs roughly 60 to 100 tokens, and the output shows an estimate. Choosing is a local lookup without GitHub or a model. Keep the file short: a rule that one linter, test or type can enforce belongs there instead.

The choice depends on the declared paths and components. A rule with wrong paths is missed, and code that breaks a rule is not detected. The log is a note on this machine, not proof that the agent followed anything.
