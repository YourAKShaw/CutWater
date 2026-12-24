# ADR 0011: crash-safe issue creation through intents

**Status:** accepted (2026-12-24)

**Context.** GitHub offers no idempotency key for creating an issue. If cutwater, the agent or the network dies between GitHub accepting the request and the answer arriving, the issue exists but nobody knows its number. Sending the request again makes a duplicate. Finding the issue by title is a guess: titles repeat, get edited, and can be copied by a stranger.

## Decision

Every issue is created through an **intent**: an id, the frozen request and a journal entry.

```text
PREPARED ──(journal flushed to disk)──► MAY_HAVE_SENT ──► CONFIRMED
    ▲                                        │
    └── GitHub answered with a refusal ──────┤
                                             └──(the user says so)──► ABANDONED
```

1. **The journal is written first.** `MAY_HAVE_SENT` is flushed to disk before the request leaves. If it cannot be saved, nothing is sent.
2. **The first request carries the marker.** The body ends with `<!-- cutwater:issue-intent:v1 repo=… id=… request=sha256:… -->`. Adding it later would leave the same gap. The marker holds no secret and no user text.
3. **At most one request per intent.** After `MAY_HAVE_SENT`, cutwater only searches. A unique issue with the exact id, repository, request digest and author is adopted. More than one, a damaged marker, another author or another digest is a **conflict**. Finding nothing is **unknown**, because an absent search result does not prove that no issue was created.
4. **Only the user releases an unknown.** `issue abandon --yes abandon` is a confirmation gate.
5. **Search by listing, not by the search index**, which lags. All states are read, page by page, and pull requests are skipped. A page that fails makes the result unknown.
6. **A confirmed issue is checked by its node id.** People may edit, close or relabel it; cutwater does not undo that.

The journal lives in `<git common dir>/cutwater/operations/v1/`: shared by worktrees, never committed, readable only by the user. Each file holds the request (title, body and labels, already secret-scanned) and no token. A lock file allows one process per intent on a host; the lock of a dead process is taken over.

An identical request in the same clone resumes its intent, so re-running the same command after a crash is safe. `--key` derives the id from a stable name instead, which also survives a lost journal and an edited draft. Changing the request under the same key is a conflict.

## Alternatives

| Option | Why not |
| :--- | :--- |
| Retry the request | Makes duplicates; this is the bug |
| Look the issue up by title | Titles are neither unique nor stable, and anyone can write one |
| Comment or label as the marker | A second request, so a crash between the two leaves an unmarked issue |
| Commit the journal | Puts drafts and transient state into history, and conflicts between branches |
| A lock on GitHub (a ref or an issue) | Needs more permission, and a crash leaves a stale lock for everyone |

## Limits

- This prevents silent duplicates from one clone. It does **not** promise exactly-once creation. Two clones running the same keyless request each create an issue. Two clones using the same key at the same moment can also both create one; a later search reports that as a conflict.
- An unknown outcome may need a person. That is the price of never guessing.
- A search reads at most 5,000 issues and pull requests; beyond that the result is unknown.
- Manual mode, with raw `gh issue create`, has none of these guarantees.
