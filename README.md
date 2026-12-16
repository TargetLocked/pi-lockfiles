# pi-lockfiles

Lockfiles for [pi-lockfile](https://github.com/TargetLocked/pi-lockfile): the exact commits of the pi packages my pi clients may run. Audits move the pins forward. Full audit reports live in a separate private repository, so this repo holds only lockfiles, the watch list and the tooling that guards them.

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
| `tools/lockfiles.mjs` | me | The deterministic parts: checking upstream, recording a review, validating, verifying. |
| `.github/workflows/` | me | `check.yml` starts the audit when needed; `verify.yml` guards `main`. |

## tools/lockfiles.mjs

Plain Node (20+ for most commands, 22.18+ for `validate`), no dependencies.

```sh
node tools/lockfiles.mjs check      # watched packages whose track branch has unreviewed commits (JSON)
node tools/lockfiles.mjs validate   # every lockfile, and base.json with each other one, through pi-lockfile's
                                    # own parser at the commit base.json pins
node tools/lockfiles.mjs record --repo github.com/owner/repo --commit <tip> \
  --verdict approved|escalated|rejected --reason "one line" --report <url>
node tools/lockfiles.mjs verify <from> [<to>]
```

`record` is the only way an audit changes the repo. It sets `lastReview` and, when approved, the pin (or adds `{"source": ...}` on a first audit); checks that the approved commit is on the upstream `track` branch; refuses any change beyond that; validates; and commits with a `Lockfile-Audit: <repo>` trailer. `verify` re-checks every commit carrying that trailer. These rules catch mistakes. They do not stop a compromised audit task, which has push access anyway; `git log` and `git revert` are the backstop.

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

## When audits run

`check.yml` runs every Sunday and whenever `watch.json` changes on `main` (so adding a package starts its first audit), except for pushes whose last commit is an audit's own `record` commit. It runs `check` and, only if something is pending, starts the audit task with the list, using the `CC_ROUTINE_TOKEN` secret. Weeks with no upstream changes cost nothing.

`verify.yml` runs on every push to `main`: the CLI's tests, `validate`, and `verify` over the pushed commits. A failure means a bad audit commit is already on `main`; revert it.

## How the audit decides

For each pending package, the audit reviews base..tip with the oss-audit skill and then decides:

| Verdict | Meaning | Pin |
|---|---|---|
| approved | Confident the change is safe for an end user | Moved to the new commit, committed straight to `main` |
| escalated | Anything it could not clear with confidence, including any need for install scripts (`allowBuilds`) | Unchanged; push notification |
| rejected | Clearly unsafe | Unchanged; push notification |

Each audit commit names the package, the commit range and the verdict, so `git log` is the ledger and `git revert` undoes an approval. The report for every verdict is in the private TargetLocked/pi-lockfiles-report repository, and the audit commit links to it.

To approve an escalated commit after reviewing it, run `record` with `--verdict approved` for that commit (or move the pin and set `lastReview.verdict` by hand).
