# pi-lockfiles

Lockfiles for [pi-lockfile](https://github.com/TargetLocked/pi-lockfile): the exact commits of the pi packages my pi clients may run. A weekly scheduled audit moves the pins forward. Full audit reports live in a separate doc, so this repo holds only lockfiles and the watch list.

## Use from a client

`~/.pi/agent/pi-lockfile.json`:

```json
{
  "lockfiles": ["https://raw.githubusercontent.com/TargetLocked/pi-lockfiles/main/base.json"]
}
```

A machine-specific lockfile goes next to `base.json` (for example `laptop.json`) and is added to that machine's `lockfiles`.

## Files

| File | Written by | Holds |
|---|---|---|
| `base.json`, other `*.json` lockfiles | the audit, and me | The pins clients enforce. Format: [pi-lockfile README](https://github.com/TargetLocked/pi-lockfile#lockfile-format). |
| `watch.json` | me (`packages`), the audit (`lastReview`) | Which packages the audit follows, and where. |

Check every change before committing it, the same way clients will read it:

```sh
node <pi-lockfile checkout>/src/cli.ts validate base.json            # each lockfile on its own
node <pi-lockfile checkout>/src/cli.ts validate base.json laptop.json # base with each machine lockfile
```

## watch.json

```json
{
  "watchVersion": 1,
  "packages": [
    {
      "repo": "github.com/owner/pi-something",
      "track": "main",
      "lockfiles": ["base.json"],
      "note": "why I use it",
      "lastReview": {
        "commit": "<full commit>",
        "base": "<full commit, or null for a first audit>",
        "verdict": "approved",
        "date": "2026-12-20"
      }
    }
  ]
}
```

- `repo`, `track`, `lockfiles`, `note`: set by me. `track` is the upstream branch to follow; `lockfiles` lists where the package's pin lives.
- `lastReview`: set by the audit after every review. A commit already reviewed is not audited again, whatever the verdict.

To start watching a package, add an entry without `lastReview`. The next run does a full audit and, if it approves, adds the entry to each listed lockfile. To stop, remove the entry from `watch.json` and from the lockfiles.

pi-lockfile itself is pinned in `base.json` but not watched: I bump it by hand.

## How the weekly audit decides

For each watched package whose `track` branch has moved past both its pin and `lastReview.commit`, the audit reviews the change with the oss-audit skill and then decides:

| Verdict | Meaning | Pin |
|---|---|---|
| approved | Confident the change is safe for an end user | Moved to the new commit, committed straight to `main` |
| escalated | Anything it could not clear with confidence, including any need for install scripts (`allowBuilds`) | Unchanged; push notification |
| rejected | Clearly unsafe | Unchanged; push notification |

Each audit commit names the package, the commit range and the verdict, so `git log` is the ledger and `git revert` undoes an approval. The report for every verdict is in the [pi-lockfiles audit reports](https://claude.ai/artifact/8sTDQGcPfi8hSySMYNn5Rt) doc.

To approve an escalated commit after reviewing it, move the pin in the lockfile and set `lastReview.verdict` to `approved` by hand.
