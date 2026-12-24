# ADR 0017: repository invariants

**Status:** accepted (2026-12-24)

**Context.** An agent that reads only the files connected to a change misses contracts that no import shows: middleware order, environment fallbacks, event side effects, start-up order. Keeping the whole conversation or repository in context is expensive and does not make those rules visible either.

## Decision

1. **One small file, `.github/cutwater-invariants.json`, written by people.** Each rule has an id, one sentence, a reason, paths, components and a source.
2. **No rule without a source:** a quote from a tracked file, or a decision with an issue number and the person who confirmed it. Summaries made by a model do not count.
3. **The choice is a plain lookup** by changed paths, by files that a dependency tool adds, and by components one step apart. Every pick has a reason and every omission is listed.
4. **A quote is the staleness check.** If the sentence is gone from its source, the rule is in doubt. A hash of the file would raise an alarm for every unrelated edit.
5. **Rules in doubt are shown separately and never as instructions.** Contradictions are declared, not inferred.
6. **`verify` commands are shown, not run.** The file is repository content, so running them would let a pull request execute code. All text is scanned for injected instructions.
7. **What a task received is logged** in the git common directory, so an omission can be looked up later.

## Consequences

The working tree's file is used, not the default branch's, because rules change together with the code. The output says so when a branch edits the file. This is unlike the [policy](0016-policy-snapshot.md), which restrains the agent and therefore must not come from its branch.

A wrong path or a missing relation hides a rule, and code that breaks a rule is not detected.

## Rejected

- **A knowledge graph, or an own dependency graph:** other tools do that; their results can be passed in.
- **Deriving rules from code or imports:** a guess would look like a fact.
- **A confidence score:** nobody could say what 0.8 means.
