#!/usr/bin/env node
/**
 * Deterministic helpers for this repo, used by the GitHub Actions and by the audit task.
 *
 *   check     which watched packages have upstream commits that were never reviewed (for a
 *             package inside a monorepo, only commits that change what the client loads)
 *   record    write one review result (reviews.json, and the pin if approved), validate, verify, commit
 *   validate  check every lockfile with pi-lockfile's own parser, at the commit base.json pins
 *   verify    check that audit commits in a range changed only what an audit may change
 *   deps-lock write the package.json and package-lock.json pi-lockfile installs from for a
 *             package of a pnpm monorepo (for the audit's dependency scan)
 *
 * Plain JavaScript (Node 20+), no dependencies.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = process.env.LOCKFILES_ROOT ? resolve(process.env.LOCKFILES_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REPO_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/[A-Za-z0-9_.-]+){2,}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const VERDICTS = ["approved", "escalated", "rejected"];
const TRAILER = "Lockfile-Audit";
const WATCH = "watch.json";
const REVIEWS = "reviews.json";
const SELF_IDENTITY = "github.com/TargetLocked/pi-lockfile";
const SUBPATH_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

// ---------- formats ----------

export function parseWatch(doc) {
	const errors = [];
	if (!isObject(doc) || doc.watchVersion !== 1 || !Array.isArray(doc.packages)) {
		throw new Error(`${WATCH}: expected {"watchVersion": 1, "packages": [...]}`);
	}
	for (const key of Object.keys(doc)) if (!["watchVersion", "packages", "note"].includes(key)) errors.push(`unknown key "${key}"`);
	const seen = new Set();
	const wholeRepos = new Set();
	const pathRepos = new Set();
	doc.packages.forEach((p, i) => {
		const at = `packages[${i}]`;
		if (!isObject(p)) return errors.push(`${at}: not an object`);
		for (const key of Object.keys(p)) {
			if (key === "lastReview") errors.push(`${at}: lastReview moved to ${REVIEWS}`);
			else if (key === "paths") errors.push(`${at}: "paths" was replaced by one entry per package, each with its own "path"`);
			else if (!["repo", "path", "track", "tags", "lockfiles", "alsoWatch", "note"].includes(key)) errors.push(`${at}: unknown key "${key}"`);
		}
		if (p.path !== undefined && !isSubpath(p.path)) errors.push(`${at}: "path" must be a package directory such as "packages/pi-foo"`);
		if (typeof p.repo !== "string" || !REPO_RE.test(p.repo)) errors.push(`${at}: "repo" must look like github.com/owner/repo`);
		else {
			const key = packageKey(p);
			if (seen.has(key)) errors.push(`${at}: ${key} is listed twice`);
			seen.add(key);
			(p.path === undefined ? wholeRepos : pathRepos).add(p.repo);
		}
		if (p.repo === SELF_IDENTITY) errors.push(`${at}: pi-lockfile itself is bumped by hand, not watched`);
		if (typeof p.track !== "string" || !/^[A-Za-z0-9._/-]+$/.test(p.track)) errors.push(`${at}: "track" must be a branch name`);
		if (p.tags !== undefined && (typeof p.tags !== "string" || !/^[A-Za-z0-9._/*-]+$/.test(p.tags))) {
			errors.push(`${at}: "tags" must be a tag pattern such as "v*" (only * is special)`);
		}
		if (!Array.isArray(p.lockfiles) || p.lockfiles.length === 0 || !p.lockfiles.every(isLockfileName)) {
			errors.push(`${at}: "lockfiles" must list lockfile names such as "base.json"`);
		}
		if (p.alsoWatch !== undefined) {
			if (p.path === undefined) errors.push(`${at}: "alsoWatch" needs "path" (without a path, every commit is reviewed anyway)`);
			if (!Array.isArray(p.alsoWatch) || !p.alsoWatch.every(isSubpath)) errors.push(`${at}: "alsoWatch" must list files or directories in the repository`);
		}
		if (p.note !== undefined && typeof p.note !== "string") errors.push(`${at}: "note" must be a string`);
	});
	for (const repo of wholeRepos) if (pathRepos.has(repo)) errors.push(`${repo} is watched both whole and by path; pi-lockfile allows one or the other`);
	if (errors.length) throw new Error(`${WATCH}: invalid\n  - ${errors.join("\n  - ")}`);
	return doc;
}

/** reviews.json: the audit's state, keyed by package. Missing file = no reviews yet. */
export function parseReviews(doc) {
	if (doc === undefined) return { reviewsVersion: 1, reviews: {} };
	if (!isObject(doc) || doc.reviewsVersion !== 1 || !isObject(doc.reviews)) {
		throw new Error(`${REVIEWS}: expected {"reviewsVersion": 1, "reviews": {...}}`);
	}
	const errors = [];
	for (const key of Object.keys(doc)) if (!["reviewsVersion", "reviews"].includes(key)) errors.push(`unknown key "${key}"`);
	for (const [key, r] of Object.entries(doc.reviews)) {
		if (!isPackageKey(key)) errors.push(`"${key}" is not a package key (host/owner/repo, or host/owner/repo//path)`);
		const problem = reviewProblem(r);
		if (problem) errors.push(`${key}: ${problem}`);
	}
	if (errors.length) throw new Error(`${REVIEWS}: invalid\n  - ${errors.join("\n  - ")}`);
	return doc;
}

function reviewProblem(r) {
	if (!isObject(r)) return "not an object";
	const keys = Object.keys(r).sort().join(",");
	if (keys !== "base,commit,date,verdict") return `must have exactly base, commit, date, verdict (has ${keys})`;
	if (!SHA_RE.test(r.commit)) return "commit must be a full commit id";
	if (r.base !== null && !SHA_RE.test(r.base)) return "base must be a full commit id or null";
	if (!VERDICTS.includes(r.verdict)) return `verdict must be one of ${VERDICTS.join(", ")}`;
	if (!DATE_RE.test(r.date)) return "date must be YYYY-MM-DD";
	return undefined;
}

/** A watched package's key: its repository, plus `//path` for a package inside a monorepo (as entryKey). */
export function packageKey(pkg) {
	return pkg.path === undefined ? pkg.repo : `${pkg.repo}//${pkg.path}`;
}

function isPackageKey(key) {
	const i = key.indexOf("//");
	return i < 0 ? REPO_RE.test(key) : REPO_RE.test(key.slice(0, i)) && isSubpath(key.slice(i + 2));
}

/** A relative path inside a repository, the way pi-lockfile accepts a "path". */
export function isSubpath(p) {
	return typeof p === "string" && p !== "" && p.split("/").every((seg) => SUBPATH_SEGMENT_RE.test(seg) && seg !== "." && seg !== ".." && seg !== ".git");
}

function isLockfileName(name) {
	return typeof name === "string" && /^[A-Za-z0-9._-]+\.json$/.test(name) && name !== WATCH && name !== REVIEWS && !name.startsWith("package");
}

/** `git:<identity>@<ref>` → identity and ref; anything else → undefined. */
export function parseSource(source) {
	if (typeof source !== "string") return undefined;
	const m = source.match(/^git:([^@\s]+)(?:@(\S+))?$/);
	if (!m) return undefined;
	const slash = m[1].indexOf("/");
	return { identity: m[1].slice(0, slash).toLowerCase() + m[1].slice(slash), ref: m[2] };
}

export function findEntry(lockfile, identity) {
	const packages = Array.isArray(lockfile?.packages) ? lockfile.packages : [];
	const index = packages.findIndex((e) => parseSource(e?.source)?.identity === identity);
	return index < 0 ? undefined : { index, entry: packages[index], ref: parseSource(packages[index].source).ref };
}

/** How pi-lockfile tells entries apart: the repository, plus `//path` for a package inside it. */
export function entryKey(entry) {
	const id = parseSource(entry?.source)?.identity;
	if (id === undefined) return undefined;
	return typeof entry.path === "string" ? `${id}//${entry.path}` : id;
}

export function findByKey(lockfile, key) {
	const packages = Array.isArray(lockfile?.packages) ? lockfile.packages : [];
	const index = packages.findIndex((e) => entryKey(e) === key);
	return index < 0 ? undefined : { index, entry: packages[index], ref: parseSource(packages[index].source).ref };
}

/** The pin before an audit: the package's entry in its first lockfile. */
function currentPin(pkg, files) {
	return findByKey(files[pkg.lockfiles[0]], packageKey(pkg))?.ref ?? null;
}

function newEntry(pkg, source) {
	return pkg.path === undefined ? { source } : { source, path: pkg.path };
}

function findPackage(watch, key) {
	return watch.packages.find((p) => packageKey(p) === key);
}

// ---------- the change rules ----------

/**
 * What one audit of package `key` may change: its entry in reviews.json and, when
 * approved, the commit in its `source` in each of its lockfiles (or a new entry on a
 * first audit). Nothing else, in no other file, not even another package of the same
 * repository: watch.json is mine alone. Returns a list of violations.
 */
export function changeViolations(key, before, after, changedPaths) {
	const v = [];
	let watch;
	let reviewsBefore;
	let reviewsAfter;
	try {
		watch = parseWatch(before[WATCH]);
		reviewsBefore = parseReviews(before[REVIEWS]);
		reviewsAfter = parseReviews(after[REVIEWS]);
	} catch (err) {
		return [err.message];
	}
	const pkgBefore = findPackage(watch, key);
	if (!pkgBefore) return [`${key} is not in ${WATCH}`];
	const allowed = new Set([REVIEWS, ...pkgBefore.lockfiles]);
	for (const p of changedPaths) if (!allowed.has(p)) v.push(`${p} changed, but an audit of ${key} may only change ${[...allowed].join(", ")}`);

	// reviews.json: only this package's entry.
	const ids = new Set([...Object.keys(reviewsBefore.reviews), ...Object.keys(reviewsAfter.reviews)]);
	for (const id of ids) {
		if (id !== key && stable(reviewsBefore.reviews[id]) !== stable(reviewsAfter.reviews[id])) {
			v.push(`${REVIEWS}: ${id} changed, but this audit is for ${key}`);
		}
	}
	const review = reviewsAfter.reviews[key];
	if (!review) return [...v, `${REVIEWS}: ${key} has no review after the audit`];
	if (stable(review) === stable(reviewsBefore.reviews[key])) v.push(`${REVIEWS}: the review of ${key} did not change`);

	const basePin = currentPin(pkgBefore, before);
	if (review.base !== basePin) v.push(`${REVIEWS}: base is ${review.base}, but the pin before the audit was ${basePin}`);

	// Lockfiles: only this package's entry, only its source, only to the reviewed commit,
	// only if approved.
	const expected = `git:${pkgBefore.repo}@${review.commit}`;
	for (const name of pkgBefore.lockfiles) {
		const b = before[name];
		const a = after[name];
		if (b === undefined && a === undefined) continue;
		if (!isObject(a) || !Array.isArray(a.packages)) {
			v.push(`${name}: missing or not a lockfile after the audit`);
			continue;
		}
		const bp = isObject(b) && Array.isArray(b.packages) ? b.packages : [];
		if (isObject(b) && stable(omit(b, "packages")) !== stable(omit(a, "packages"))) v.push(`${name}: top-level fields changed`);
		const added = a.packages.slice(bp.length);
		if (a.packages.length < bp.length) v.push(`${name}: entries were removed`);
		bp.forEach((e, i) => {
			const f = a.packages[i];
			if (entryKey(e) !== key) {
				if (stable(e) !== stable(f)) v.push(`${name}: entry ${entryKey(e) ?? i} changed, but this audit is for ${key}`);
				return;
			}
			if (stable(omit(e, "source")) !== stable(omit(f ?? {}, "source"))) v.push(`${name}: ${key} changed outside "source"`);
			if (f?.source !== e.source) {
				if (review.verdict !== "approved") v.push(`${name}: pin moved although the verdict is ${review.verdict}`);
				if (f?.source !== expected) v.push(`${name}: pin is ${f?.source}, expected ${expected}`);
			}
		});
		if (added.length > 0) {
			const want = findByKey(b, key) ? [] : [newEntry(pkgBefore, expected)];
			if (review.verdict !== "approved") v.push(`${name}: entries added although the verdict is ${review.verdict}`);
			if (stable(added) !== stable(want)) {
				v.push(`${name}: new entries must be exactly ${want.map((w) => JSON.stringify(w)).join(", ") || "none (the entry was already there)"}`);
			}
		}
		if (review.verdict === "approved" && findByKey(a, key)?.entry.source !== expected) {
			v.push(`${name}: approved, but ${key} is not pinned to ${review.commit}`);
		}
	}
	return v;
}

// ---------- commands ----------

/**
 * The newest tag matching `pattern` (`*` matches anything) and the commit it points at.
 * "Newest" is by version order (v1.10.0 > v1.9.2, a pre-release < its release), not by
 * date, so moving or re-pushing an old tag cannot make it the target.
 */
export function newestTag(lsRemoteTagsOutput, pattern) {
	// Each * becomes a capture group; versions are compared on what the *s matched, so a
	// per-package prefix (`pi-foo-v*`) is never read as part of the version.
	const re = new RegExp(`^${pattern.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("(.*)")}$`);
	const tags = new Map();
	for (const line of lsRemoteTagsOutput.split("\n").filter(Boolean)) {
		const [sha, ref] = line.split("\t");
		const m = ref?.match(/^refs\/tags\/(.+?)(\^\{\})?$/);
		const hit = m && m[1].match(re);
		if (!hit) continue;
		// An annotated tag is listed twice; the peeled (^{}) line is the commit.
		if (m[2] || !tags.has(m[1])) tags.set(m[1], { sha, version: hit.slice(1).join("") || m[1] });
	}
	if (tags.size === 0) return undefined;
	const [tag] = [...tags.keys()].sort((a, b) => compareVersions(tags.get(a).version, tags.get(b).version) || a.localeCompare(b)).slice(-1);
	return { tag, commit: tags.get(tag).sha };
}

export function compareVersions(a, b) {
	const parse = (t) => {
		const m = t.match(/(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?/);
		return m ? { nums: m[1].split(".").map(Number), pre: m[2] } : { nums: [], pre: t };
	};
	const x = parse(a);
	const y = parse(b);
	for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
		const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
		if (d !== 0) return d;
	}
	if (x.pre === undefined || y.pre === undefined) return x.pre === y.pre ? a.localeCompare(b) : x.pre === undefined ? 1 : -1;
	return x.pre.localeCompare(y.pre, "en", { numeric: true }) || a.localeCompare(b);
}

function lsRemote(url, ref) {
	const out = git(["ls-remote", "--", url, ref], { timeout: 60_000 });
	const line = out.split("\n").find((l) => l.endsWith(`\t${ref}`));
	if (!line) throw new Error(`${url} has no ${ref}`);
	return line.split("\t")[0];
}

/**
 * Which watched packages need an audit. Packages of the same repository are checked
 * together (one ls-remote, one fetch of their commits) but each against its own pin,
 * tip and review.
 */
export function check() {
	const watch = parseWatch(readJson(WATCH));
	const { reviews } = parseReviews(readJson(REVIEWS, true));
	const result = { pending: [], current: [], errors: [] };
	const byRepo = new Map();
	for (const p of watch.packages) byRepo.set(p.repo, [...(byRepo.get(p.repo) ?? []), p]);
	for (const [repo, pkgs] of byRepo) {
		const items = [];
		try {
			const url = `https://${repo}`;
			const heads = new Map();
			let tagList;
			for (const p of pkgs) {
				const key = packageKey(p);
				try {
					let tip;
					let tag;
					if (p.tags) {
						tagList ??= git(["ls-remote", "--tags", "--", url], { timeout: 60_000 });
						const newest = newestTag(tagList, p.tags);
						if (!newest) throw new Error(`no tag matches ${p.tags}`);
						({ tag, commit: tip } = newest);
					} else {
						if (!heads.has(p.track)) heads.set(p.track, lsRemote(url, `refs/heads/${p.track}`));
						tip = heads.get(p.track);
					}
					const files = Object.fromEntries(p.lockfiles.map((f) => [f, readJson(f, true)]));
					const base = currentPin(p, files);
					const pinnedEverywhere = p.lockfiles.every((f) => findByKey(files[f], key)?.ref === tip);
					const review = reviews[key];
					const reviewed = review?.commit === tip;
					const item = { package: key, repo, ...(p.path ? { path: p.path } : {}), track: p.track, ...(tag ? { tag } : {}), lockfiles: p.lockfiles, base, tip, firstAudit: base === null };
					if (pinnedEverywhere || reviewed) {
						result.current.push({ ...item, reason: reviewed && !pinnedEverywhere ? `tip already reviewed: ${review.verdict}` : "pinned at tip" });
					} else if (!p.path) {
						result.pending.push(item);
					} else {
						items.push({ pkg: p, item });
					}
				} catch (err) {
					result.errors.push({ package: key, error: err.message });
				}
			}
			if (items.length === 0) continue;
			// Packages inside a monorepo: what the client loads is the path and what it pulls in.
			// If none of that changed since the pin, the pin is as good as the tip.
			const commits = [...new Set(items.flatMap(({ item }) => [item.tip, ...(item.base ? [item.base] : [])]))];
			withCommits(repo, commits, (dir) => {
				for (const { pkg, item } of items) {
					try {
						const scope = watchedChanges(dir, pkg, item.base, item.tip);
						if (item.base !== null && scope.changed.length === 0) {
							result.current.push({ ...item, reason: `no change since ${item.base.slice(0, 7)} in ${scope.watched.join(", ")}` });
						} else {
							result.pending.push({ ...item, watched: scope.watched, ...(item.base !== null ? { changed: scope.changed } : {}) });
						}
					} catch (err) {
						result.errors.push({ package: item.package, error: err.message });
					}
				}
			});
		} catch (err) {
			for (const { item } of items) result.errors.push({ package: item.package, error: err.message });
		}
	}
	return result;
}

/**
 * The paths in a monorepo that decide what a client of `pkg` runs at `commit`: its
 * `path` and `alsoWatch`, and, when the root is an npm workspace and the package has
 * dependencies, the root's package.json and lockfile plus the sibling packages it
 * depends on (pi-lockfile then installs from the root lockfile and links those siblings
 * from the same worktree).
 */
export function watchedPathsAt(dir, pkg, commit) {
	const out = new Set([pkg.path, ...(pkg.alsoWatch ?? [])]);
	const root = jsonAt(dir, commit, "package.json");
	const ws = Array.isArray(root?.workspaces) ? root.workspaces : Array.isArray(root?.workspaces?.packages) ? root.workspaces.packages : [];
	// pi-lockfile runs no install for packages without dependencies, so then the root's files don't matter.
	const hasDeps = Object.keys(jsonAt(dir, commit, `${pkg.path}/package.json`)?.dependencies ?? {}).length > 0;
	if (ws.length === 0 || !hasDeps) return [...out];
	for (const f of ["package.json", "package-lock.json", "npm-shrinkwrap.json"]) if (objectAt(dir, commit, f) !== "(absent)") out.add(f);
	const byName = new Map();
	for (const pattern of ws) {
		if (typeof pattern !== "string" || pattern.includes("..")) continue;
		const dirs = pattern.endsWith("/*")
			? lsTreeDirs(dir, commit, pattern.slice(0, -2)).map((d) => `${pattern.slice(0, -2)}/${d}`)
			: [pattern.replace(/\/$/, "")];
		for (const d of dirs) {
			const name = jsonAt(dir, commit, `${d}/package.json`)?.name;
			if (typeof name === "string") byName.set(name, d);
		}
	}
	const queue = [pkg.path];
	const seen = new Set();
	while (queue.length) {
		const d = queue.shift();
		if (seen.has(d)) continue;
		seen.add(d);
		const manifest = jsonAt(dir, commit, `${d}/package.json`);
		for (const dep of [...Object.keys(manifest?.dependencies ?? {}), ...Object.keys(manifest?.optionalDependencies ?? {})]) {
			const sibling = byName.get(dep);
			if (sibling && !seen.has(sibling)) {
				out.add(sibling);
				queue.push(sibling);
			}
		}
	}
	return [...out];
}

/**
 * Which watched paths differ between base and tip (git object ids, so no file contents are
 * compared), plus, for a package pi-lockfile installs from a pnpm-lock.yaml, whether its part of
 * that lockfile changed: the lockfile as a whole changes with every dependency bump anywhere in
 * the monorepo.
 */
export function watchedChanges(dir, pkg, base, tip) {
	const watched = [...new Set([...watchedPathsAt(dir, pkg, tip), ...(base ? watchedPathsAt(dir, pkg, base) : [])])].sort();
	const changed = base ? watched.filter((p) => objectAt(dir, base, p) !== objectAt(dir, tip, p)) : [...watched];
	if (pnpmLockedAt(dir, pkg, tip) || (base && pnpmLockedAt(dir, pkg, base))) {
		const tipSlice = pnpmSliceAt(dir, pkg, tip);
		if (tipSlice !== undefined) {
			const label = pnpmSliceLabel(pkg);
			watched.push(label);
			if (!base || pnpmSliceAt(dir, pkg, base) !== tipSlice) changed.push(label);
		}
	}
	return { watched, changed };
}

export const pnpmSliceLabel = (pkg) => `pnpm-lock.yaml (${pkg.path}'s dependencies)`;

/**
 * Whether pi-lockfile takes this package's dependency versions from the root pnpm-lock.yaml at
 * `commit`: a package with dependencies, not in npm workspaces, without a lockfile of its own.
 */
function pnpmLockedAt(dir, pkg, commit) {
	if (!pkg.path) return false;
	const root = jsonAt(dir, commit, "package.json");
	const ws = Array.isArray(root?.workspaces) ? root.workspaces : Array.isArray(root?.workspaces?.packages) ? root.workspaces.packages : [];
	if (ws.length > 0) return false;
	if (Object.keys(jsonAt(dir, commit, `${pkg.path}/package.json`)?.dependencies ?? {}).length === 0) return false;
	if (["package-lock.json", "npm-shrinkwrap.json"].some((f) => objectAt(dir, commit, `${pkg.path}/${f}`) !== "(absent)")) return false;
	return objectAt(dir, commit, "pnpm-lock.yaml") !== "(absent)";
}

let pnpmModule;
/**
 * pi-lockfile's pnpm-lock.yaml reader at the version clients run, or null if that version has
 * none (its clients then don't pin these dependencies, so there is nothing to compare).
 */
export function pnpmLockModule() {
	if (pnpmModule === undefined) {
		const file = join(validatorCheckout(), "src", "pnpm-lock.ts");
		pnpmModule = existsSync(file) ? file : null;
	}
	return pnpmModule;
}

/**
 * The package's part of pnpm-lock.yaml at `commit` as pi-lockfile reads it (exact versions,
 * checksums, platforms), as canonical JSON; the reason pi-lockfile would refuse it; or
 * undefined when the client's pi-lockfile does not read pnpm-lock.yaml.
 */
function pnpmSliceAt(dir, pkg, commit) {
	if (!pnpmLockedAt(dir, pkg, commit)) return "(not installed from pnpm-lock.yaml)";
	const lib = pnpmLockModule();
	if (!lib) return undefined;
	const input = JSON.stringify({
		lock: execFileSync("git", ["-C", dir, "show", `${commit}:pnpm-lock.yaml`], { encoding: "utf-8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 120_000 }),
		importer: pkg.path,
		manifest: jsonAt(dir, commit, `${pkg.path}/package.json`),
	});
	const script = `import { pnpmSlice, readPnpmLock } from ${JSON.stringify(pathToFileURL(lib).href)};
const sorted = (v) => Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
let text = "";
for await (const chunk of process.stdin) text += chunk;
const { lock, importer, manifest } = JSON.parse(text);
try {
	const slice = pnpmSlice(readPnpmLock(lock), importer, { dependencies: manifest?.dependencies, optionalDependencies: manifest?.optionalDependencies });
	process.stdout.write(JSON.stringify({ slice: sorted(slice) }));
} catch (err) {
	process.stdout.write(JSON.stringify({ error: err.message }));
}`;
	const nodeArgs = nodeNeedsStripFlag() ? ["--experimental-strip-types", "--no-warnings"] : [];
	const out = JSON.parse(execFileSync(process.execPath, [...nodeArgs, "--input-type=module", "-e", script], { input, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024, timeout: 120_000 }));
	return out.error !== undefined ? `(refused: ${out.error})` : JSON.stringify(out.slice);
}

/** A throwaway repo holding just these commits and their trees; blobs are fetched when read. */
function withCommits(repo, commits, fn) {
	const parent = mkdtempSync(join(tmpdir(), "lockfiles-trees-"));
	const dir = join(parent, "repo.git");
	try {
		mkdirSync(dir);
		git(["init", "-q", "--bare", `--object-format=${commits[0].length === 64 ? "sha256" : "sha1"}`, dir]);
		git(["-C", dir, "remote", "add", "origin", `https://${repo}`]);
		git(["-C", dir, "config", "remote.origin.promisor", "true"]);
		git(["-C", dir, "config", "remote.origin.partialclonefilter", "blob:none"]);
		git(["-C", dir, "fetch", "-q", "--depth", "1", "--filter=blob:none", "--no-tags", "origin", ...commits], { timeout: 300_000 });
		return fn(dir);
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
}

function objectAt(dir, commit, path) {
	try {
		return git(["-C", dir, "rev-parse", "--verify", "-q", `${commit}:${path}`]).trim();
	} catch {
		return "(absent)";
	}
}

function jsonAt(dir, commit, path) {
	try {
		return JSON.parse(git(["-C", dir, "show", `${commit}:${path}`]));
	} catch {
		return undefined;
	}
}

function lsTreeDirs(dir, commit, path) {
	try {
		return git(["-C", dir, "ls-tree", "--format=%(objecttype) %(path)", `${commit}:${path}`])
			.split("\n")
			.filter((l) => l.startsWith("tree "))
			.map((l) => l.slice(5));
	} catch {
		return [];
	}
}

export function record({ package: key, repo: repoFlag, commit, verdict, reason, report, date, offline, skipValidate, noCommit }) {
	key ??= repoFlag;
	if (!key) throw new Error("--package is required: the key check printed (host/owner/repo, or host/owner/repo//path)");
	if (!SHA_RE.test(commit ?? "")) throw new Error("--commit must be a full commit id");
	if (!VERDICTS.includes(verdict)) throw new Error(`--verdict must be one of ${VERDICTS.join(", ")}`);
	if (!reason) throw new Error("--reason is required: one line on why");
	const dirty = git(["status", "--porcelain"]).trim();
	if (dirty) throw new Error(`working tree is not clean:\n${dirty}`);

	const watch = parseWatch(readJson(WATCH));
	const pkg = findPackage(watch, key);
	if (!pkg) throw new Error(`${key} is not in ${WATCH}`);
	const { repo } = pkg;
	const before = snapshot(pkg.lockfiles, (f) => readJson(f, true));
	parseReviews(before[REVIEWS]);
	const after = structuredClone(before);
	const base = currentPin(pkg, before);
	const reviewDate = date ?? new Date().toISOString().slice(0, 10);

	const reviews = after[REVIEWS] ?? { reviewsVersion: 1, reviews: {} };
	reviews.reviews[key] = { commit, base, verdict, date: reviewDate };
	reviews.reviews = Object.fromEntries(Object.entries(reviews.reviews).sort(([a], [b]) => a.localeCompare(b)));
	after[REVIEWS] = reviews;
	if (verdict === "approved") {
		if (!offline) assertOnBranch(repo, pkg.track, commit);
		for (const f of pkg.lockfiles) {
			const doc = after[f] ?? { lockfileVersion: 1, packages: [] };
			const hit = findByKey(doc, key);
			if (hit) doc.packages[hit.index].source = `git:${repo}@${commit}`;
			else doc.packages.push(newEntry(pkg, `git:${repo}@${commit}`));
			after[f] = doc;
		}
	}
	const changed = Object.keys(after).filter((f) => f !== WATCH && stable(after[f]) !== stable(before[f]));
	const violations = changeViolations(key, before, after, changed);
	if (violations.length) throw new Error(`refusing to record:\n  - ${violations.join("\n  - ")}`);

	for (const f of changed) writeFileSync(join(ROOT, f), `${JSON.stringify(after[f], null, 2)}\n`);
	try {
		if (!skipValidate) validate();
	} catch (err) {
		for (const f of changed) {
			if (before[f] === undefined) rmSync(join(ROOT, f), { force: true });
			else writeFileSync(join(ROOT, f), `${JSON.stringify(before[f], null, 2)}\n`);
		}
		throw err;
	}
	const [, ownerRepo] = key.match(/^[^/]+\/(.+)$/);
	const subject = `${ownerRepo}: ${base ? base.slice(0, 7) : "new"}..${commit.slice(0, 7)} ${verdict}`;
	const body = [reason, report ? `Report: ${report}` : undefined].filter(Boolean).join("\n");
	if (noCommit) return { subject, changed };
	git(["add", "--", ...changed]);
	git(["commit", "-q", "-m", subject, "-m", body, "-m", `${TRAILER}: ${key}`]);
	return { subject, changed, commit: git(["rev-parse", "HEAD"]).trim() };
}

/** The reviewed commit must be on the tracked branch upstream, not just any object. */
function assertOnBranch(repo, track, commit) {
	const parent = mkdtempSync(join(tmpdir(), "lockfiles-anc-"));
	const dir = join(parent, "repo.git");
	try {
		// A clone takes the remote's object format (SHA-1 or SHA-256); commits only, no trees.
		git(["clone", "-q", "--bare", "--filter=tree:0", "--single-branch", "--branch", track, "--no-tags", `https://${repo}`, dir], { timeout: 300_000 });
		try {
			git(["-C", dir, "merge-base", "--is-ancestor", commit, "HEAD"]);
		} catch {
			throw new Error(`${commit} is not on ${repo} ${track}`);
		}
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
}

/** Run pi-lockfile's validator, at the commit base.json pins, on every lockfile and base + each other. */
export function validate() {
	const lockfiles = listLockfiles();
	const validator = validatorCheckout();
	const nodeArgs = nodeNeedsStripFlag() ? ["--experimental-strip-types", "--no-warnings"] : [];
	const runs = lockfiles.map((f) => [f]);
	if (lockfiles.includes("base.json")) for (const f of lockfiles) if (f !== "base.json") runs.push(["base.json", f]);
	for (const files of runs) {
		try {
			execFileSync(process.execPath, [...nodeArgs, join(validator, "src", "cli.ts"), "validate", ...files], { cwd: ROOT, stdio: "pipe", encoding: "utf-8" });
		} catch (err) {
			throw new Error(`validate ${files.join(" ")} failed:\n${(err.stderr || err.stdout || err.message).trim()}`);
		}
	}
	return runs;
}

/**
 * pi-lockfile's validator at the version clients run: the commit base.json pins, or, when
 * base.json lets it follow a branch (or leaves it out), the current tip of that branch
 * (the default branch).
 */
function validatorCheckout() {
	if (process.env.PI_LOCKFILE_DIR) return resolve(process.env.PI_LOCKFILE_DIR);
	const ref = findEntry(readJson("base.json", true), SELF_IDENTITY)?.ref;
	const dir = join(ROOT, ".cache", "pi-lockfile");
	if (!ref || !SHA_RE.test(ref)) {
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dirname(dir), { recursive: true });
		git(["clone", "-q", "--depth", "1", ...(ref ? ["--branch", ref] : []), `https://${SELF_IDENTITY}`, dir], { timeout: 300_000 });
		return dir;
	}
	const pin = ref;
	let head;
	try {
		head = git(["-C", dir, "rev-parse", "HEAD"]).trim();
	} catch {}
	if (head !== pin) {
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dir, { recursive: true });
		git(["-C", dir, "init", "-q", `--object-format=${pin.length === 64 ? "sha256" : "sha1"}`]);
		git(["-C", dir, "fetch", "-q", "--depth", "1", `https://${SELF_IDENTITY}`, pin], { timeout: 300_000 });
		git(["-C", dir, "checkout", "-q", "--detach", "FETCH_HEAD"]);
	}
	return dir;
}

function nodeNeedsStripFlag() {
	const [maj, min] = process.versions.node.split(".").map(Number);
	if (maj > 23 || (maj === 23 && min >= 6) || (maj === 22 && min >= 18)) return false;
	if ((maj === 22 && min >= 6) || maj === 23) return true;
	throw new Error(`Node ${process.versions.node} cannot run pi-lockfile's validator; use Node 22.18 or later`);
}

/**
 * Check every commit in from..to that carries the Lockfile-Audit trailer (the package key). With
 * auditOnly, every commit must be an audit commit (how audit pull requests are merged).
 */
export function verify(from, to = "HEAD", { auditOnly = false } = {}) {
	const range = !from || /^0+$/.test(from) ? [to] : [`${from}..${to}`];
	const commits = git(["rev-list", "--reverse", ...range]).split("\n").filter(Boolean);
	const report = [];
	for (const c of commits) {
		const identity = git(["log", "-1", `--format=%(trailers:key=${TRAILER},valueonly)`, c]).trim();
		if (!identity) {
			if (auditOnly) report.push({ commit: c, identity: "(none)", violations: [`not an audit commit (no ${TRAILER} trailer)`] });
			continue;
		}
		const parents = git(["rev-list", "--parents", "-n", "1", c]).trim().split(" ").slice(1);
		if (parents.length !== 1) {
			report.push({ commit: c, identity, violations: ["audit commits must have exactly one parent"] });
			continue;
		}
		const changed = git(["diff-tree", "--no-commit-id", "--name-only", "-r", parents[0], c]).split("\n").filter(Boolean);
		const files = [...new Set([WATCH, REVIEWS, ...changed.filter((f) => f.endsWith(".json"))])];
		const at = (rev) => Object.fromEntries(files.map((f) => [f, showJson(rev, f)]));
		const before = at(parents[0]);
		// Lockfiles the package names, even unchanged ones, so the "approved means pinned" rule sees them.
		try {
			for (const f of findPackage(parseWatch(before[WATCH]), identity)?.lockfiles ?? []) {
				if (!(f in before)) before[f] = showJson(parents[0], f);
			}
		} catch {}
		const after = Object.fromEntries(Object.keys(before).map((f) => [f, showJson(c, f)]));
		report.push({ commit: c, identity, violations: changeViolations(identity, before, after, changed) });
	}
	return report;
}

// ---------- audit branches and pull requests ----------

/** Start a run's branch from the current origin/main. */
export function begin(now = new Date()) {
	const dirty = git(["status", "--porcelain"]).trim();
	if (dirty) throw new Error(`working tree is not clean:\n${dirty}`);
	git(["fetch", "-q", "origin", "main"], { timeout: 120_000 });
	const stamp = now.toISOString();
	const branch = `audit/${stamp.slice(0, 10)}-${stamp.slice(11, 13)}${stamp.slice(14, 16)}`;
	git(["switch", "-q", "-c", branch, "FETCH_HEAD"]);
	return branch;
}

/** Pull request title and body from the run's audit commits: only what those public commits already say. */
export function prText(commits, date) {
	const lines = commits.map(({ subject, body }) => {
		const paragraphs = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
		const reason = paragraphs.find((p) => !p.startsWith(`${TRAILER}:`) && !p.startsWith("Report:"))?.split("\n")[0];
		const report = body.match(/^Report: (\S+)/m)?.[1];
		return `- ${subject}${reason ? `: ${reason}` : ""}${report ? ` ([report](${report}))` : ""}`;
	});
	return {
		title: `Audit ${date}: ${commits.length} package${commits.length === 1 ? "" : "s"}`,
		body: [...lines, "", "Merged by merge-audit.yml once verify passes. Reports are private."].join("\n"),
	};
}

/**
 * Verify the branch (audit commits only), push it and open its pull request through
 * GitHub's REST API (`gh api`; GraphQL is not needed). Never merges.
 */
export function submit({ repo, dryRun } = {}) {
	const branch = git(["branch", "--show-current"]).trim();
	if (!branch.startsWith("audit/")) throw new Error(`not on an audit/ branch (on ${branch || "a detached HEAD"}); start with \`begin\``);
	const dirty = git(["status", "--porcelain"]).trim();
	if (dirty) throw new Error(`working tree is not clean:\n${dirty}`);
	git(["fetch", "-q", "origin", "main"], { timeout: 120_000 });
	const base = git(["merge-base", "FETCH_HEAD", "HEAD"]).trim();
	const report = verify(base, "HEAD", { auditOnly: true });
	if (report.length === 0) throw new Error("the branch has no audit commits: nothing to submit");
	const bad = report.filter((r) => r.violations.length);
	if (bad.length) throw new Error(`refusing to submit:\n${bad.map((r) => `  ${r.commit.slice(0, 12)} ${r.identity}\n    - ${r.violations.join("\n    - ")}`).join("\n")}`);

	const commits = git(["rev-list", "--reverse", `${base}..HEAD`]).split("\n").filter(Boolean).map((c) => ({
		subject: git(["log", "-1", "--format=%s", c]).trim(),
		body: git(["log", "-1", "--format=%b", c]),
	}));
	const { title, body } = prText(commits, branch.slice("audit/".length, "audit/".length + 10));
	const slug = repo ?? repoSlug();
	if (dryRun) return { branch, slug, title, body };

	git(["push", "-q", "-u", "origin", branch], { timeout: 300_000 });
	const [owner] = slug.split("/");
	try {
		const open = JSON.parse(gh(["api", `repos/${slug}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`]));
		if (open.length) return { branch, slug, title, url: open[0].html_url, existing: true };
		const created = JSON.parse(gh(["api", "--method", "POST", `repos/${slug}/pulls`, "-f", `title=${title}`, "-f", `head=${branch}`, "-f", "base=main", "-f", `body=${body}`]));
		return { branch, slug, title, url: created.html_url };
	} catch (err) {
		throw new Error(
			[`${branch} is pushed, but its pull request could not be opened: ${err.message}`, `Open it against main on ${slug} with exactly this title and body:`, "--- title ---", title, "--- body ---", body].join("\n"),
		);
	}
}

function repoSlug() {
	const url = git(["remote", "get-url", "origin"]).trim();
	const m = url.match(/([^/:]+)\/([^/]+?)(?:\.git)?\/?$/);
	if (!m) throw new Error(`cannot tell owner/repo from origin ${url}; pass --repo owner/repo`);
	return `${m[1]}/${m[2]}`;
}

function gh(args) {
	try {
		return execFileSync("gh", args, { cwd: ROOT, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
	} catch (err) {
		throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${(err.stderr || err.message).trim()}`);
	}
}

/**
 * For the package at `path` in a checkout of a pnpm monorepo: write into `out` the package.json
 * and package-lock.json that pi-lockfile (at the version clients run) builds from the root's
 * pnpm-lock.yaml and installs with `npm ci`. Returns false if clients don't install it that way.
 */
export function depsLock(checkout, path, out) {
	const lib = pnpmLockModule();
	if (!lib || !existsSync(join(checkout, "pnpm-lock.yaml"))) return false;
	const script = `import { pnpmInstallPlan } from ${JSON.stringify(pathToFileURL(lib).href)};
const [root, dir] = process.argv.slice(1);
process.stdout.write(JSON.stringify(pnpmInstallPlan(root, dir) ?? null));`;
	const nodeArgs = nodeNeedsStripFlag() ? ["--experimental-strip-types", "--no-warnings"] : [];
	let plan;
	try {
		plan = JSON.parse(execFileSync(process.execPath, [...nodeArgs, "--input-type=module", "-e", script, resolve(checkout), resolve(checkout, path)], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, timeout: 120_000 }));
	} catch (err) {
		const msg = (err.stderr || err.message).trim().split("\n").find((l) => /Error:/.test(l)) ?? (err.stderr || err.message).trim();
		throw new Error(`pi-lockfile refuses to install ${path} from pnpm-lock.yaml: ${msg.replace(/^.*?Error: /, "")}`);
	}
	if (!plan) return false;
	mkdirSync(out, { recursive: true });
	writeFileSync(join(out, "package.json"), `${JSON.stringify(plan.manifest, null, 2)}\n`);
	writeFileSync(join(out, "package-lock.json"), `${JSON.stringify(plan.packageLock, null, 2)}\n`);
	return true;
}

// ---------- helpers ----------

function git(args, opts = {}) {
	return execFileSync("git", args, { cwd: ROOT, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: opts.timeout ?? 120_000 });
}

function showJson(rev, file) {
	try {
		return JSON.parse(git(["show", `${rev}:${file}`]));
	} catch {
		return undefined;
	}
}

function readJson(file, optional = false) {
	const p = join(ROOT, file);
	if (!existsSync(p)) {
		if (optional) return undefined;
		throw new Error(`${file} not found`);
	}
	return JSON.parse(readFileSync(p, "utf-8"));
}

function snapshot(lockfiles, read) {
	return Object.fromEntries([[WATCH, read(WATCH)], [REVIEWS, read(REVIEWS)], ...lockfiles.map((f) => [f, read(f)])]);
}

export function listLockfiles() {
	return readdirSync(ROOT).filter(isLockfileName).sort((a, b) => (a === "base.json" ? -1 : b === "base.json" ? 1 : a.localeCompare(b)));
}

function isObject(v) {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function omit(obj, key) {
	if (!isObject(obj)) return obj;
	const { [key]: _, ...rest } = obj;
	return rest;
}

/** JSON with sorted keys, for comparisons that ignore key order. */
export function stable(v) {
	if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
	if (isObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
	return JSON.stringify(v ?? null);
}

// ---------- CLI ----------

function parseFlags(args) {
	const flags = {};
	const rest = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (!a.startsWith("--")) rest.push(a);
		else if (["--offline", "--skip-validate", "--no-commit", "--github-output", "--json", "--audit-only", "--dry-run"].includes(a)) flags[camel(a.slice(2))] = true;
		else flags[camel(a.slice(2))] = args[++i];
	}
	return { flags, rest };
}

function camel(s) {
	return s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function writeGithubOutput(name, value) {
	const file = process.env.GITHUB_OUTPUT;
	if (!file) return;
	const delim = `EOF_${Math.random().toString(36).slice(2)}`;
	writeFileSync(file, `${name}<<${delim}\n${value}\n${delim}\n`, { flag: "a" });
}

export function firePayload(result) {
	return [
		`Pending updates found by \`node tools/lockfiles.mjs check\` in ${process.env.GITHUB_REPOSITORY ?? "this lockfiles repository"}.`,
		"Audit exactly these, base..tip (base null means a first audit of the whole package). Record each with --package <its \"package\" key>:",
		"",
		"```json",
		JSON.stringify(result.pending, null, 2),
		"```",
	].join("\n");
}

async function main(argv) {
	const [command, ...args] = argv;
	const { flags, rest } = parseFlags(args);
	switch (command) {
		case "check": {
			const result = check();
			if (flags.githubOutput) {
				writeGithubOutput("pending", String(result.pending.length));
				writeGithubOutput("payload", firePayload(result));
			}
			console.log(JSON.stringify(result, null, 2));
			return result.errors.length ? 2 : 0;
		}
		case "record": {
			const r = record({ ...flags });
			console.log(r.commit ? `committed ${r.commit.slice(0, 12)} ${r.subject}` : `would commit: ${r.subject} (${r.changed.join(", ")})`);
			return 0;
		}
		case "begin": {
			console.log(begin());
			return 0;
		}
		case "submit": {
			const r = submit({ repo: flags.repo, dryRun: flags.dryRun });
			if (flags.dryRun) console.log(`would push ${r.branch} and open on ${r.slug}:\n${r.title}\n\n${r.body}`);
			else console.log(`${r.existing ? "already open" : "opened"}: ${r.url}`);
			return 0;
		}
		case "deps-lock": {
			if (rest.length !== 3) throw new Error("usage: deps-lock <checkout> <path> <out dir>");
			if (!depsLock(rest[0], rest[1], rest[2])) {
				console.log(`${rest[1]}: not installed from pnpm-lock.yaml by the pi-lockfile clients run; its dependency versions are not pinned`);
				return 3;
			}
			console.log(`wrote ${join(rest[2], "package.json")} and package-lock.json`);
			return 0;
		}
		case "validate": {
			const runs = validate();
			for (const files of runs) console.log(`ok  ${files.join(" + ")}`);
			return 0;
		}
		case "verify": {
			const report = verify(rest[0], rest[1], { auditOnly: flags.auditOnly });
			let bad = 0;
			for (const r of report) {
				if (r.violations.length) {
					bad++;
					console.log(`FAIL ${r.commit.slice(0, 12)} ${r.identity}\n  - ${r.violations.join("\n  - ")}`);
				} else console.log(`ok   ${r.commit.slice(0, 12)} ${r.identity}`);
			}
			if (report.length === 0) {
				console.log("no audit commits in range");
				if (flags.auditOnly) return 1;
			}
			return bad ? 1 : 0;
		}
		default:
			console.error(
				[
					"usage:",
					"  node tools/lockfiles.mjs check [--github-output]",
					"  node tools/lockfiles.mjs record --package HOST/OWNER/REPO[//PATH] --commit SHA --verdict approved|escalated|rejected --reason TEXT [--report URL] [--offline] [--no-commit]",
					"  node tools/lockfiles.mjs begin                     # start audit/<date>-<time> from origin/main",
					"  node tools/lockfiles.mjs submit [--dry-run] [--repo OWNER/REPO]   # verify, push, open the PR (REST)",
					"  node tools/lockfiles.mjs validate",
					"  node tools/lockfiles.mjs verify FROM [TO] [--audit-only]",
				].join("\n"),
			);
			return 64;
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(err) => {
			console.error(err.message);
			process.exit(1);
		},
	);
}
