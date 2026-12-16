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
| `watch.json` | me | Which packages the audit follows, and where. |
| `reviews.json` | the audit, through `record` | The last reviewed commit and verdict per package. |
| `tools/lockfiles.mjs` | me | The deterministic parts: checking upstream, recording a review, validating, verifying. |
| `.github/workflows/` | me | `check.yml` starts the audit when needed; `verify.yml` guards `main`. |

## tools/lockfiles.mjs

Plain Node (20+ for most commands, 22.18+ for `validate`), no dependencies.

```sh
node tools/lockfiles.mjs check      # watched packages whose track branch has unreviewed commits (JSON)
node tools/lockfiles.mjs validate   # every lockfile, and base.json with each other one, through pi-lockfile's
                                    # own parser at the version base.json gives it (a pinned commit, or the
                                    # tip of the branch it follows)
node tools/lockfiles.mjs begin      # start this run's branch audit/<date>-<time> from origin/main
node tools/lockfiles.mjs record --repo github.com/owner/repo --commit <tip> \
  --verdict approved|escalated|rejected --reason "one line" --report <url>
node tools/lockfiles.mjs submit     # verify the branch (audit commits only), push it, open its PR
node tools/lockfiles.mjs verify <from> [<to>] [--audit-only]
```

`submit` opens the pull request through GitHub's REST API (`gh api`), because GraphQL is blocked in the audit task's environment. The PR's title and body are built from the audit commits' messages, which are public anyway.

`record` is the only way an audit changes the repo. It sets the package's entry in `reviews.json` and, when approved, the pin (or adds `{"source": ...}` on a first audit); checks that the approved commit is on the upstream `track` branch; refuses any change beyond that; validates; and commits with a `Lockfile-Audit: <repo>` trailer. `verify` re-checks every commit carrying that trailer. These rules catch mistakes. They do not stop a compromised audit task, which has push access anyway; `git log` and `git revert` are the backstop.

## watch.json

Mine alone: the audit never changes it.

```json
{
  "watchVersion": 1,
  "packages": [
    { "repo": "github.com/owner/pi-something", "track": "main", "lockfiles": ["base.json"], "note": "why I use it" }
  ]
}
```

`track` is the upstream branch to follow; `lockfiles` lists where the package's pin lives.

To start watching a package, add an entry. The push starts its first audit, which, if it approves, adds the entry to each listed lockfile. To stop, remove the entry from `watch.json` and from the lockfiles.

pi-lockfile itself is pinned in `base.json` but not watched: I bump it by hand.

## reviews.json

Written only by `record`: the last reviewed commit of each package and its verdict. A commit already reviewed is not audited again, whatever the verdict.

```json
{
  "reviewsVersion": 1,
  "reviews": {
    "github.com/owner/pi-something": { "commit": "<full commit>", "base": "<full commit, or null for a first audit>", "verdict": "approved", "date": "2026-12-20" }
  }
}
```

## When audits run

`check.yml` runs every Sunday and whenever `watch.json` changes on `main` (so adding a package starts its first audit). Audit commits never touch `watch.json`, so they don't start a check. It runs `check` and, only if something is pending, starts the audit task with the list, using the `CC_ROUTINE_TOKEN` secret. Weeks with no upstream changes cost nothing.

## How audit results reach main

The audit never pushes to `main`. Each run puts its `record` commits on a branch `audit/<date>-<time>` and opens one pull request. A ruleset on `main` requires a pull request and the `verify` check.

`merge-audit.yml` then merges the pull request as the Actions bot, which has no bypass, so the ruleset applies. A pull request's own `verify` run uses the branch's copy of the workflow and tools, so the merge job doesn't take its word. Before merging it re-checks the branch with `main`'s copy of `tools/lockfiles.mjs`:

- every commit must be an audit commit (`verify --audit-only`), changing only that package's entry in `reviews.json` and its lockfile pins;
- `validate` must pass on the result.

It merges with rebase, pinned to the exact head commit that was checked. Pull requests can only be opened by collaborators, and the job only merges `audit/*` branches from this repository opened by me (the audit task acts as me).

`verify.yml` also runs on every push to `main`, which catches mistakes in my own direct pushes.

## How the audit decides

For each pending package, the audit reviews base..tip with the oss-audit skill and then decides:

| Verdict | Meaning | Pin |
|---|---|---|
| approved | Confident the change is safe for an end user | Moved to the new commit, merged through the audit PR |
| escalated | Anything it could not clear with confidence, including any need for install scripts (`allowBuilds`) | Unchanged; push notification |
| rejected | Clearly unsafe | Unchanged; push notification |

Each audit commit names the package, the commit range and the verdict, so `git log` is the ledger and `git revert` undoes an approval. The report for every verdict is in the private TargetLocked/pi-lockfiles-report repository, and the audit commit links to it.

To approve an escalated commit after reviewing it, run `record` with `--verdict approved` for that commit.
