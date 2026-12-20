# pi-lockfiles

Lockfiles for [pi-lockfile](https://github.com/TargetLocked/pi-lockfile): the exact commits of the pi packages my pi clients may run. Audits move the pins forward. Full audit reports live in a separate private repository, so this repo holds only lockfiles, the watch list and the tooling that guards them.

## Use from a client

On a machine that already has pi (and git, node 22.18+, npm):

```sh
curl -fsSL https://raw.githubusercontent.com/TargetLocked/pi-lockfiles/main/setup.sh | bash
```

`setup.sh` adds `base.json` to `~/.pi/agent/pi-lockfile.json` (keeping anything already there), fetches pi-lockfile at the ref `base.json` gives it into a temporary directory, and runs its `status` to show what would change. After you confirm, it backs up `settings.json` and runs pi-lockfile's `sync`, which installs pi-lockfile and every locked package without lifecycle scripts and removes every npm or git package no lockfile lists (local-path packages stay). pi itself is not run; restart it afterwards. Options:

```sh
./setup.sh --lockfile laptop.json   # subscribe to a machine-specific lockfile too (URL or path; repeatable)
./setup.sh --dry-run                # show what would change, then put pi-lockfile.json back
./setup.sh --yes                    # apply without asking (also: curl ... | bash -s -- --yes)
./setup.sh --agent-dir DIR          # default: $PI_CODING_AGENT_DIR, else ~/.pi/agent
```

Running it again on a machine that is already set up changes nothing.

By hand instead: install pi-lockfile (see its [setup](https://github.com/TargetLocked/pi-lockfile#setup)) and create `~/.pi/agent/pi-lockfile.json`:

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
| `setup.sh` | me | Sets up pi-lockfile and `base.json` on a machine that already has pi. |
| `tools/lockfiles.mjs` | me | The deterministic parts: checking upstream, recording a review, validating, verifying. |
| `.github/workflows/` | me | `check.yml` starts the audit when needed; `verify.yml` guards `main`. |

## tools/lockfiles.mjs

Plain Node (20+ for most commands, 22.18+ for `validate`), no dependencies.

```sh
node tools/lockfiles.mjs check      # watched packages whose track branch has unreviewed commits (JSON);
                                    # for a package inside a monorepo, only commits that change what clients run
node tools/lockfiles.mjs validate   # every lockfile, and base.json with each other one, through pi-lockfile's
                                    # own parser at the version base.json gives it (a pinned commit, or the
                                    # tip of the branch it follows)
node tools/lockfiles.mjs begin      # start this run's branch audit/<date>-<time> from origin/main
node tools/lockfiles.mjs record --package github.com/owner/repo[//path] --commit <tip> \
  --verdict approved|escalated|rejected --reason "one line" --report <url>
node tools/lockfiles.mjs submit     # verify the branch (audit commits only), push it, open its PR
node tools/lockfiles.mjs verify <from> [<to>] [--audit-only]
node tools/lockfiles.mjs deps-lock <checkout> <path> <out>  # the package.json and package-lock.json pi-lockfile installs
                                    # from for a pnpm monorepo package (exit 3 if its versions aren't pinned)
```

`submit` opens the pull request through GitHub's REST API (`gh api`), because GraphQL is blocked in the audit task's environment. The PR's title and body are built from the audit commits' messages, which are public anyway.

`record` is the only way an audit changes the repo. It sets the package's entry in `reviews.json` and, when approved, the pin (or adds `{"source": ...}`, plus `"path"` for a package inside a monorepo, on a first audit); checks that the approved commit is on the upstream `track` branch; refuses any change beyond that, including to other packages of the same repository; validates; and commits with a `Lockfile-Audit: <package key>` trailer. A package's key is its repository (`github.com/owner/repo`), or `github.com/owner/repo//<path>` for a package inside a monorepo; `check` prints it as `package`, and `reviews.json` is keyed by it. `verify` re-checks every commit carrying that trailer. These rules catch mistakes. They do not stop a compromised audit task, which has push access anyway; `git log` and `git revert` are the backstop.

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

### Following releases instead of the branch

Add `"tags": "v*"` (a tag pattern; only `*` is special) to audit releases rather than every push:

```json
{ "repo": "github.com/owner/pi-something", "track": "main", "tags": "v*", "lockfiles": ["base.json"] }
```

- `check` then targets the newest matching tag, by version order (`v1.10.0` after `v1.9.2`, a pre-release before its release), instead of the branch tip. Only the part matched by `*` is compared, so a monorepo that tags each package separately works with a per-package pattern such as `"tags": "pi-statusline-v*"` on that package's entry. Pushes after a release don't start an audit; the next tag does.
- The pin is still the commit the tag points at, never the tag name, because tags can be moved. An approved commit must still be on `track`.
- Without `tags`, a package follows its branch as before. A repository with no matching tag shows up as an error in `check`.

### Packages inside a monorepo

To use some packages of a monorepo rather than the whole repository, give each its own entry with a `path`:

```json
{ "repo": "github.com/owner/pi-packages", "path": "packages/pi-foo", "track": "main", "tags": "pi-foo-v*", "lockfiles": ["base.json"] },
{ "repo": "github.com/owner/pi-packages", "path": "packages/pi-bar", "track": "main", "lockfiles": ["base.json"] }
```

- Each entry is a package of its own: its own lockfile entry, `{"source": "git:<repo>@<commit>", "path": "packages/pi-foo"}`, its own pin, `tags`, review and audit. pi-lockfile installs every pinned commit of a repository as a worktree of one clone, so packages may sit at different commits.
- `check` handles the entries of one repository together (one `ls-remote`, one fetch), but reports each package on its own, and only as pending when something a client of it actually runs changed since its pin: its path; for an npm workspace root, the sibling packages it depends on; and, when it has dependencies, the root `package.json` and `package-lock.json` the install reads. In a pnpm monorepo, where pi-lockfile 0.4 installs the package's dependencies at the exact versions of the root `pnpm-lock.yaml`, `check` compares the package's part of that lockfile (its dependencies and theirs, with versions and checksums), listed as `pnpm-lock.yaml (<path>'s dependencies)`, not the whole file, which changes with every dependency bump anywhere in the repository. A lockfile pi-lockfile would refuse counts as a change. Commits that touch only other packages leave the pin where it is, at no cost.
- `alsoWatch` (optional) adds more files or directories to compare, for a package that loads code from elsewhere in the repository by relative path. The audit says when one is needed.
- A repository is watched either whole or by path, not both.

Lockfile entries with `path` need pi-lockfile 0.2 or later, both on clients and as the validator; packages of one repository at different commits need 0.3.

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

`check.yml` runs every Sunday and whenever `watch.json` changes on `main` (so adding a package starts its first audit). Audit commits never touch `watch.json`, so they don't start a check. It runs `check` and, only if something is pending, starts the audit task with the list, using the `CC_ROUTINE_TOKEN` secret and the `CC_ROUTINE_ID` repository variable (the task's `trig_...` id). Without the variable the workflow fails with an error saying so. Weeks with no upstream changes cost nothing.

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
