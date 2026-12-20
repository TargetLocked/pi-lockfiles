#!/usr/bin/env bash
# Set up pi-lockfile and this repository's lockfiles on a machine that already has pi.
#
#   curl -fsSL https://raw.githubusercontent.com/TargetLocked/pi-lockfiles/main/setup.sh | bash
#   ./setup.sh [--lockfile URL|PATH]... [--agent-dir DIR] [--dry-run] [--yes]
#
# 1. Adds base.json (and any --lockfile) to <agentDir>/pi-lockfile.json, keeping what is there.
# 2. Runs pi-lockfile's own sync, from a temporary clone of the commit base.json gives it, to
#    show what would change: it installs every locked package (pi-lockfile included) without
#    lifecycle scripts, and removes every npm or git package no lockfile lists.
# 3. After you confirm, backs up settings.json and applies the sync. pi itself is not run.
#
# Needs git, node 22.18+ and npm. The agent directory is --agent-dir, else
# $PI_CODING_AGENT_DIR, else ~/.pi/agent, the same lookup pi and pi-lockfile use.

set -euo pipefail

# Everything is in main, called on the last line, so that `curl ... | bash` has read the
# whole script before anything runs, and nothing run from it can eat the rest of it.
main() {
exec </dev/null

BASE_URL="https://raw.githubusercontent.com/TargetLocked/pi-lockfiles/main/base.json"
SELF_REPO="github.com/TargetLocked/pi-lockfile"

usage() {
	cat <<'EOF'
usage: setup.sh [--lockfile URL|PATH]... [--agent-dir DIR] [--dry-run] [--yes]

  --lockfile LOC   subscribe to another lockfile as well (https:// URL or file path); repeatable
  --agent-dir DIR  pi's agent directory (default: $PI_CODING_AGENT_DIR, else ~/.pi/agent)
  --dry-run        show what would change, then put pi-lockfile.json back as it was
  --yes, -y        apply without asking (needed when there is no terminal to ask on)
EOF
}

die() {
	echo "setup.sh: $*" >&2
	exit 1
}

AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
EXTRA=()
DRY_RUN=0
YES=0
while [ $# -gt 0 ]; do
	case "$1" in
	--agent-dir) [ $# -ge 2 ] || die "--agent-dir needs a directory"; AGENT_DIR="$2"; shift 2 ;;
	--lockfile) [ $# -ge 2 ] || die "--lockfile needs a URL or path"; EXTRA+=("$2"); shift 2 ;;
	--dry-run) DRY_RUN=1; shift ;;
	--yes | -y) YES=1; shift ;;
	-h | --help) usage; exit 0 ;;
	*) usage >&2; exit 64 ;;
	esac
done

for cmd in git node npm; do
	command -v "$cmd" >/dev/null 2>&1 || die "$cmd is not on PATH"
done
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' ||
	die "pi-lockfile needs node 22.18 or later (found $(node --version))"

# shellcheck disable=SC2088 # a literal ~ the shell did not expand
case "$AGENT_DIR" in "~") AGENT_DIR="$HOME" ;; "~/"*) AGENT_DIR="$HOME/${AGENT_DIR#"~/"}" ;; esac
[ -d "$AGENT_DIR" ] || die "no pi agent directory at $AGENT_DIR (install pi and start it once, or pass --agent-dir)"
AGENT_DIR="$(cd "$AGENT_DIR" && pwd -P)"
CONFIG="$AGENT_DIR/pi-lockfile.json"
SETTINGS="$AGENT_DIR/settings.json"

# A relative --lockfile path means relative to here; pi-lockfile.json would resolve it from its own directory.
LOCKFILES=("$BASE_URL")
for loc in ${EXTRA[@]+"${EXTRA[@]}"}; do
	# shellcheck disable=SC2088 # pi-lockfile expands a leading ~ itself
	case "$loc" in
	https://* | /* | "~" | "~/"*) LOCKFILES+=("$loc") ;;
	*://*) die "a lockfile must be an https:// URL or a file path: $loc" ;;
	*) [ -e "$loc" ] || die "no such lockfile: $loc"; LOCKFILES+=("$(cd "$(dirname "$loc")" && pwd -P)/$(basename "$loc")") ;;
	esac
done

TMP="$(mktemp -d "${TMPDIR:-/tmp}/pi-lockfile-setup.XXXXXX")"
STATE_DIR="$AGENT_DIR/pi-lockfile"
STATE_EXISTED=0
[ -e "$STATE_DIR" ] && STATE_EXISTED=1
CONFIG_TOUCHED=0 # 1 once pi-lockfile.json differs from what we found
KEEP_CONFIG=0    # 1 once the sync has applied with it
cleanup() {
	if [ "$CONFIG_TOUCHED" = 1 ] && [ "$KEEP_CONFIG" = 0 ]; then
		if [ -f "$TMP/config.orig" ]; then cp "$TMP/config.orig" "$CONFIG"; else rm -f "$CONFIG"; fi
		echo "pi-lockfile.json put back as it was." >&2
		# The check's lockfile cache and lock files, if this run made them.
		if [ "$STATE_EXISTED" = 0 ]; then rm -rf "$STATE_DIR"; fi
	fi
	rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# --- pi-lockfile's code, at the ref base.json pins it to -----------------------------------
# shellcheck disable=SC2016 # JavaScript, not shell
REF="$(node -e '
	const [url, repo] = process.argv.slice(1);
	(async () => {
		const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const doc = await res.json();
		const prefix = `git:${repo}`;
		const entry = (doc.packages ?? []).find((p) => typeof p.source === "string" && (p.source === prefix || p.source.startsWith(`${prefix}@`)));
		if (!entry) throw new Error(`no ${repo} entry`);
		console.log(entry.source.slice(prefix.length + 1) || "");
	})().catch((err) => { console.error(`${url}: ${err.message}`); process.exit(1); });
' "$BASE_URL" "$SELF_REPO")" || die "could not read base.json"

CLI_DIR="$TMP/pi-lockfile"
echo "Fetching pi-lockfile (${REF:-default branch}) ..."
if [[ "$REF" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]]; then
	git init -q "$CLI_DIR"
	git -C "$CLI_DIR" remote add origin "https://$SELF_REPO"
	git -C "$CLI_DIR" fetch -q --depth 1 origin "$REF"
	git -C "$CLI_DIR" checkout -q --detach FETCH_HEAD
else
	git clone -q --depth 1 ${REF:+--branch "$REF"} "https://$SELF_REPO" "$CLI_DIR"
fi
CLI="$CLI_DIR/src/cli.ts"
[ -f "$CLI" ] || die "pi-lockfile at ${REF:-its default branch} has no src/cli.ts"

# --- pi-lockfile.json: add the lockfiles, keep everything else ----------------------------
[ -f "$CONFIG" ] && cp "$CONFIG" "$TMP/config.orig"
# shellcheck disable=SC2016 # JavaScript, not shell
node -e '
	const fs = require("node:fs");
	const [path, out, ...wanted] = process.argv.slice(1);
	let doc = {};
	if (fs.existsSync(path)) {
		try {
			doc = JSON.parse(fs.readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
		} catch (err) {
			console.error(`${path}: ${err.message}`);
			process.exit(1);
		}
		if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
			console.error(`${path}: not a JSON object`);
			process.exit(1);
		}
	}
	const have = Array.isArray(doc.lockfiles) ? doc.lockfiles : [];
	const add = wanted.filter((l) => !have.includes(l));
	if (add.length === 0 && have.length > 0) process.exit(0);
	doc.lockfiles = [...have, ...add];
	fs.writeFileSync(out, `${JSON.stringify(doc, null, 2)}\n`);
	for (const l of add) console.log(`  + ${l}`);
' "$CONFIG" "$TMP/config.new" "${LOCKFILES[@]}" >"$TMP/config.added" || die "cannot update $CONFIG"
if [ -f "$TMP/config.new" ]; then
	echo "Subscribing in $CONFIG to:"
	cat "$TMP/config.added"
	CONFIG_TOUCHED=1
	cp "$TMP/config.new" "$CONFIG"
else
	echo "$CONFIG already subscribes to these lockfiles."
fi

# --- what a sync would change -------------------------------------------------------------
echo
echo "Checking what pi-lockfile would change (nothing is changed yet) ..."
set +e
node "$CLI" status --agent-dir "$AGENT_DIR"
STATUS=$?
set -e
case "$STATUS" in
0)
	if [ "$CONFIG_TOUCHED" = 0 ]; then
		echo "Already set up: everything matches the lockfiles."
		exit 0
	fi
	;;
2 | 3) ;;
*) die "pi-lockfile could not check this install (exit $STATUS); nothing was changed" ;;
esac

if [ "$DRY_RUN" = 1 ]; then
	echo
	echo "Dry run: nothing applied."
	exit 0
fi

echo
echo "Applying installs the packages above without lifecycle scripts, and REMOVES (deleting"
echo "their files) any npm or git package listed as removed. Local-path packages stay."
if [ "$YES" = 0 ]; then
	( : </dev/tty ) 2>/dev/null || die "no terminal to confirm on; re-run with --yes to apply"
	printf 'Apply? [y/N] ' >/dev/tty
	read -r answer </dev/tty || answer=""
	case "$answer" in
	y | Y | yes | YES) ;;
	*) echo "Nothing applied."; exit 0 ;;
	esac
fi

# --- apply --------------------------------------------------------------------------------
if [ -f "$SETTINGS" ]; then
	BACKUP="$SETTINGS.before-pi-lockfile-$(date +%Y%m%d-%H%M%S)"
	cp "$SETTINGS" "$BACKUP"
	echo "Backed up settings.json to $BACKUP"
fi
echo "Syncing ..."
set +e
node "$CLI" sync --agent-dir "$AGENT_DIR"
SYNC=$?
set -e
case "$SYNC" in
0) KEEP_CONFIG=1 ;;
2) KEEP_CONFIG=1; echo "setup.sh: some packages failed to install (see above); the next sync at pi startup retries them." >&2 ;;
*) die "sync failed (exit $SYNC); packages left as they were" ;;
esac

if [ -d "$AGENT_DIR/git/$SELF_REPO" ]; then
	echo
	echo "Done. Restart pi to load pi-lockfile and the locked packages. From then on it syncs at"
	echo "every start; /lockfile status shows what a sync would change."
else
	echo "setup.sh: pi-lockfile itself was not installed into $AGENT_DIR/git/$SELF_REPO (see above)." >&2
	exit 2
fi
}

main "$@"
