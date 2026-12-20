import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const repoDir = mkdtempSync(join(tmpdir(), "lockfiles-test-"));
process.env.LOCKFILES_ROOT = repoDir;
// record() commits with plain git: give it an identity on machines without one (CI).
Object.assign(process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" });
const { begin, changeViolations, compareVersions, depsLock, newestTag, parseReviews, parseWatch, pnpmLockModule, pnpmSliceLabel, prText, record, submit, verify, watchedChanges } = await import("./lockfiles.mjs");

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const PKG = "github.com/acme/pi-tools";
const OTHER = "github.com/acme/other";

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
const git = (...args) => execFileSync("git", args, { cwd: repoDir, env, encoding: "utf-8" }).trim();
const write = (f, v) => writeFileSync(join(repoDir, f), typeof v === "string" ? v : `${JSON.stringify(v, null, 2)}\n`);
const read = (f) => JSON.parse(readFileSync(join(repoDir, f), "utf-8"));

const watch = () => ({
	watchVersion: 1,
	packages: [
		{ repo: PKG, track: "main", lockfiles: ["base.json"] },
		{ repo: OTHER, track: "main", lockfiles: ["base.json"] },
	],
});
const reviews = (entries) => ({ reviewsVersion: 1, reviews: entries });
const lock = (...packages) => ({ lockfileVersion: 1, packages });

before(() => {
	git("init", "-q", "-b", "main");
	write("watch.json", watch());
	write("base.json", lock({ source: `git:${OTHER}@${A}`, skills: [] }));
	write("README.md", "x\n");
	git("add", "-A");
	git("commit", "-q", "-m", "init");
});
after(() => rmSync(repoDir, { recursive: true, force: true }));

describe("changeViolations", () => {
	const review = (commit, verdict, base = null) => reviews({ [PKG]: { commit, base, verdict, date: "2026-12-16" } });
	const beforeFiles = { "watch.json": watch(), "base.json": lock({ source: `git:${OTHER}@${A}` }) };
	const W = { "watch.json": watch() };

	it("accepts a first approval that adds exactly {source}", () => {
		const after = { ...W, "reviews.json": (review(B, "approved")), "base.json": lock({ source: `git:${OTHER}@${A}` }, { source: `git:${PKG}@${B}` }) };
		assert.deepEqual(changeViolations(PKG, beforeFiles, after, ["reviews.json", "base.json"]), []);
	});
	it("rejects a pin moved without approval, to another commit, or for another package", () => {
		const escalatedButPinned = { ...W, "reviews.json": (review(B, "escalated")), "base.json": lock({ source: `git:${OTHER}@${A}` }, { source: `git:${PKG}@${B}` }) };
		assert.match(changeViolations(PKG, beforeFiles, escalatedButPinned, ["reviews.json", "base.json"]).join("\n"), /verdict is escalated/);
		const wrongCommit = { ...W, "reviews.json": (review(B, "approved")), "base.json": lock({ source: `git:${OTHER}@${A}` }, { source: `git:${PKG}@${C}` }) };
		assert.match(changeViolations(PKG, beforeFiles, wrongCommit, ["reviews.json", "base.json"]).join("\n"), /must be exactly/);
		const otherMoved = { ...W, "reviews.json": (review(B, "approved")), "base.json": lock({ source: `git:${OTHER}@${C}` }, { source: `git:${PKG}@${B}` }) };
		assert.match(changeViolations(PKG, beforeFiles, otherMoved, ["reviews.json", "base.json"]).join("\n"), /changed, but this audit is for/);
	});
	it("rejects other files, unwatched entries and extra fields", () => {
		const after = { ...W, "reviews.json": (review(B, "approved")), "base.json": lock({ source: `git:${OTHER}@${A}` }, { source: `git:${PKG}@${B}`, allowBuilds: ["x"] }) };
		const v = changeViolations(PKG, beforeFiles, after, ["reviews.json", "base.json", "README.md"]).join("\n");
		assert.match(v, /README.md changed/);
		assert.match(v, /must be exactly/);
		const unwatched = { ...W, "reviews.json": (review(B, "approved")), "base.json": lock({ source: `git:${OTHER}@${A}` }, { source: `git:${PKG}@${B}` }, { source: `git:github.com/evil/x@${C}` }) };
		assert.match(changeViolations(PKG, beforeFiles, unwatched, ["reviews.json", "base.json"]).join("\n"), /new entries must be exactly \{"source":"git:github.com\/acme\/pi-tools@b+"\}$/m);
	});
	it("rejects any change to watch.json", () => {
		const after = { "watch.json": { ...watch(), note: "x" }, ...{ "reviews.json": review(B, "escalated") }, "base.json": beforeFiles["base.json"] };
		assert.match(changeViolations(PKG, beforeFiles, after, ["watch.json", "reviews.json"]).join("\n"), /watch.json changed/);
	});
	it("rejects a review base that is not the old pin", () => {
		const after = { ...W, "reviews.json": (review(B, "escalated", C)), "base.json": beforeFiles["base.json"] };
		assert.match(changeViolations(PKG, beforeFiles, after, ["reviews.json"]).join("\n"), /base is/);
	});
});

describe("prText", () => {
	it("builds the PR from the public commit messages only", () => {
		const { title, body } = prText(
			[{ subject: "acme/pi-tools: new..bbbbbbb approved", body: "small, clean\nReport: https://example.test/r\n\nLockfile-Audit: github.com/acme/pi-tools\n" }],
			"2026-12-16",
		);
		assert.equal(title, "Audit 2026-12-16: 1 package");
		assert.match(body, /^- acme\/pi-tools: new..bbbbbbb approved: small, clean \(\[report\]\(https:\/\/example.test\/r\)\)$/m);
		assert.doesNotMatch(body, /Lockfile-Audit/);
	});
});

describe("record and verify", () => {
	it("records a first approval, then an escalation, as verifiable commits", () => {
		const start = git("rev-parse", "HEAD");
		record({ repo: PKG, commit: B, verdict: "approved", reason: "small, clean", report: "https://example.test/r", offline: true, skipValidate: true, date: "2026-12-16" });
		assert.deepEqual(read("base.json").packages[1], { source: `git:${PKG}@${B}` });
		assert.equal(read("base.json").packages[0].skills.length, 0, "other entry untouched");
		record({ repo: PKG, commit: C, verdict: "escalated", reason: "new network host", offline: true, skipValidate: true, date: "2026-12-17" });
		assert.equal(read("base.json").packages[1].source, `git:${PKG}@${B}`, "escalation leaves the pin");
		assert.deepEqual(read("reviews.json").reviews[PKG], { commit: C, base: B, verdict: "escalated", date: "2026-12-17" });
		assert.deepEqual(read("watch.json"), watch(), "watch.json untouched");
		assert.match(git("log", "-1", "--format=%s%n%b"), /acme\/pi-tools: bbbbbbb..ccccccc escalated[\s\S]*Lockfile-Audit: github.com\/acme\/pi-tools/);
		const report = verify(start, "HEAD");
		assert.equal(report.length, 2);
		assert.deepEqual(report.map((r) => r.violations), [[], []]);
	});
	it("flags a commit with the trailer that changes more than it may", () => {
		const start = git("rev-parse", "HEAD");
		const b = read("base.json");
		b.packages[0].source = `git:${OTHER}@${C}`;
		write("base.json", b);
		const rev = read("reviews.json");
		rev.reviews[PKG] = { commit: A, base: B, verdict: "approved", date: "2026-12-18" };
		write("reviews.json", rev);
		git("commit", "-q", "-am", "sneaky", "-m", `Lockfile-Audit: ${PKG}`);
		const [r] = verify(start, "HEAD");
		assert.ok(r.violations.length > 0);
		git("reset", "-q", "--hard", start);
	});
	it("with auditOnly, refuses commits that are not audit commits", () => {
		const start = git("rev-parse", "HEAD");
		write("README.md", "changed\n");
		git("commit", "-q", "-am", "not an audit");
		const report = verify(start, "HEAD", { auditOnly: true });
		assert.match(report[0].violations.join(), /not an audit commit/);
		assert.deepEqual(verify(start, "HEAD"), [], "without auditOnly it is ignored");
		git("reset", "-q", "--hard", start);
	});
	it("begins a branch from origin/main and submits only audit commits (dry run)", () => {
		const origin = mkdtempSync(join(tmpdir(), "lockfiles-origin-"));
		git("init", "-q", "--bare", origin);
		git("remote", "add", "origin", origin);
		git("push", "-q", "origin", "HEAD:main");
		const branch = begin(new Date("2026-12-20T03:41:00Z"));
		assert.equal(branch, "audit/2026-12-20-0341");
		assert.throws(() => submit({ dryRun: true, repo: "o/r" }), /no audit commits/);
		const r0 = read("reviews.json");
		record({ repo: OTHER, commit: B, verdict: "escalated", reason: "new host", offline: true, skipValidate: true, date: "2026-12-20" });
		const r = submit({ dryRun: true, repo: "o/r" });
		assert.equal(r.title, "Audit 2026-12-20: 1 package");
		assert.match(r.body, /acme\/other: aaaaaaa..bbbbbbb escalated: new host/);
		write("README.md", "y\n");
		git("commit", "-q", "-am", "stray");
		assert.throws(() => submit({ dryRun: true, repo: "o/r" }), /not an audit commit/);
		git("switch", "-q", "main");
		git("branch", "-q", "-D", branch);
		git("remote", "remove", "origin");
		rmSync(origin, { recursive: true, force: true });
		assert.deepEqual(read("reviews.json"), r0);
	});
	it("refuses to record into a dirty tree or for an unwatched package", () => {
		assert.throws(() => record({ repo: "github.com/x/y", commit: A, verdict: "approved", reason: "r", offline: true, skipValidate: true }), /not in watch.json/);
		write("README.md", "changed\n");
		assert.throws(() => record({ repo: PKG, commit: A, verdict: "approved", reason: "r", offline: true, skipValidate: true }), /not clean/);
		git("checkout", "--", "README.md");
	});
});

describe("packages inside a monorepo", () => {
	const MONO = "github.com/acme/mono";
	const KA = `${MONO}//packages/a`;
	const KB = `${MONO}//packages/b`;
	const monoWatch = () => ({
		watchVersion: 1,
		packages: [
			...watch().packages,
			{ repo: MONO, path: "packages/a", track: "main", lockfiles: ["base.json"] },
			{ repo: MONO, path: "packages/b", track: "main", lockfiles: ["base.json"] },
		],
	});
	const review = (key, commit, verdict, base = null) => ({ [key]: { commit, base, verdict, date: "2026-12-16" } });
	const other = { source: `git:${OTHER}@${A}` };
	const at = (commit, path) => ({ source: `git:${MONO}@${commit}`, path });

	it("validates one entry per package in watch.json", () => {
		const bad = (...pkgs) => () => parseWatch({ watchVersion: 1, packages: pkgs.map((extra) => ({ repo: MONO, track: "main", lockfiles: ["base.json"], ...extra })) });
		assert.throws(bad({ paths: ["packages/a"] }), /replaced by one entry per package/);
		assert.throws(bad({ path: "../x" }), /"path" must be a package directory/);
		assert.throws(bad({ path: "packages/a" }, { path: "packages/a" }), /packages\/a is listed twice/);
		assert.throws(bad({}, { path: "packages/a" }), /both whole and by path/);
		assert.throws(bad({ alsoWatch: ["shared"] }), /needs "path"/);
		assert.doesNotThrow(bad({ path: "packages/a", alsoWatch: ["shared", "tsconfig.json"] }, { path: "packages/b", tags: "b-v*" }));
		assert.throws(() => parseReviews(reviews({ [`${MONO}//../x`]: { commit: A, base: null, verdict: "approved", date: "2026-12-16" } })), /not a package key/);
	});

	it("lets an audit move only its own package, not its siblings", () => {
		const W = { "watch.json": monoWatch() };
		const before = { ...W, "base.json": lock(other, at(B, "packages/b")) };
		const first = { ...W, "reviews.json": reviews(review(KA, C, "approved")), "base.json": lock(other, at(B, "packages/b"), at(C, "packages/a")) };
		assert.deepEqual(changeViolations(KA, before, first, ["reviews.json", "base.json"]), []);

		const both = { ...first, "base.json": lock(other, at(C, "packages/b"), at(C, "packages/a")) };
		assert.match(changeViolations(KA, before, both, ["reviews.json", "base.json"]).join("\n"), /packages\/b changed, but this audit is for .*packages\/a/);

		const twoAdded = { ...first, "base.json": lock(other, at(B, "packages/b"), at(C, "packages/a"), at(C, "packages/c")) };
		assert.match(changeViolations(KA, before, twoAdded, ["reviews.json", "base.json"]).join("\n"), /new entries must be exactly/);

		const otherReview = { ...first, "reviews.json": reviews({ ...review(KA, C, "approved"), ...review(KB, C, "approved") }) };
		assert.match(changeViolations(KA, before, otherReview, ["reviews.json", "base.json"]).join("\n"), /reviews.json: .*packages\/b changed/);
		assert.match(changeViolations(MONO, before, first, ["reviews.json", "base.json"]).join("\n"), /not in watch.json/);
	});

	it("records each package at its own commit, with its key in the trailer", () => {
		write("watch.json", monoWatch());
		git("commit", "-q", "-am", "watch mono");
		record({ package: KA, commit: B, verdict: "approved", reason: "first a", offline: true, skipValidate: true, date: "2026-12-16" });
		record({ package: KB, commit: C, verdict: "approved", reason: "first b", offline: true, skipValidate: true, date: "2026-12-16" });
		assert.deepEqual(read("base.json").packages.slice(-2), [at(B, "packages/a"), at(C, "packages/b")]);
		record({ package: KA, commit: C, verdict: "approved", reason: "second a", offline: true, skipValidate: true, date: "2026-12-17" });
		assert.deepEqual(read("base.json").packages.slice(-2), [at(C, "packages/a"), at(C, "packages/b")]);
		assert.deepEqual(Object.keys(read("reviews.json").reviews).filter((k) => k.startsWith(MONO)), [KA, KB]);
		assert.equal(read("reviews.json").reviews[KA].base, B);
		assert.equal(git("log", "-1", "--format=%s%n%(trailers:key=Lockfile-Audit,valueonly)").trim(), `acme/mono//packages/a: ${B.slice(0, 7)}..${C.slice(0, 7)} approved\n${KA}`);
		assert.deepEqual(verify("HEAD~3", "HEAD").map((r) => [r.identity, r.violations]), [[KA, []], [KB, []], [KA, []]]);
		assert.throws(() => record({ package: MONO, commit: C, verdict: "approved", reason: "r", offline: true, skipValidate: true }), /not in watch.json/);
	});

	it("sees only changes to what the client loads", () => {
		const up = mkdtempSync(join(tmpdir(), "lockfiles-mono-"));
		const g = (...args) => execFileSync("git", args, { cwd: up, env, encoding: "utf-8" }).trim();
		const put = (f, v) => {
			mkdirSync(join(up, f, ".."), { recursive: true });
			writeFileSync(join(up, f), typeof v === "string" ? v : JSON.stringify(v));
		};
		const commit = (m) => {
			g("add", "-A");
			g("commit", "-q", "-m", m);
			return g("rev-parse", "HEAD");
		};
		g("init", "-q", "-b", "main");
		put("package.json", { name: "mono", private: true, workspaces: ["packages/*"] });
		put("package-lock.json", "{}");
		put("packages/a/package.json", { name: "@m/a", dependencies: { "@m/c": "1.0.0", zod: "^4" } });
		put("packages/b/package.json", { name: "@m/b" });
		put("packages/c/package.json", { name: "@m/c" });
		put("packages/a/index.ts", "1");
		put("docs/x.md", "1");
		const v1 = commit("1");
		put("packages/b/index.ts", "2");
		put("docs/x.md", "2");
		const v2 = commit("2");
		put("packages/c/index.ts", "3");
		const v3 = commit("3");
		const pkg = { repo: MONO, path: "packages/a" };
		const r12 = watchedChanges(up, pkg, v1, v2);
		assert.deepEqual(r12.watched, ["package-lock.json", "package.json", "packages/a", "packages/c"]);
		assert.deepEqual(r12.changed, [], "b and docs are not watched");
		assert.deepEqual(watchedChanges(up, pkg, v2, v3).changed, ["packages/c"], "a sibling a depends on is");
		assert.deepEqual(watchedChanges(up, { ...pkg, alsoWatch: ["docs"] }, v1, v2).changed, ["docs"]);
		assert.deepEqual(watchedChanges(up, pkg, null, v3).changed, r12.watched, "a first audit covers everything watched");
		assert.deepEqual(watchedChanges(up, { repo: MONO, path: "packages/b" }, v1, v3).watched, ["packages/b"], "no dependencies, no root files");
		rmSync(up, { recursive: true, force: true });
	});

	it("sees a pnpm monorepo package's dependency changes in its part of pnpm-lock.yaml only", (t) => {
		if (!pnpmLockModule()) return t.skip("pi-lockfile at the version base.json gives does not read pnpm-lock.yaml");
		const up = mkdtempSync(join(tmpdir(), "lockfiles-pnpm-"));
		const g = (...args) => execFileSync("git", args, { cwd: up, env, encoding: "utf-8" }).trim();
		const put = (f, v) => {
			mkdirSync(join(up, f, ".."), { recursive: true });
			writeFileSync(join(up, f), typeof v === "string" ? v : JSON.stringify(v));
		};
		const commit = (m) => {
			g("add", "-A");
			g("commit", "-q", "-m", m);
			return g("rev-parse", "HEAD");
		};
		const integrity = { "2.1.2": "sha512-sGkPx+VjMtmA6MX27oA4FBFELFCZZ4S4XqeGOXCv68tT+jb3vk/RyaKWP0PTKyWtmLSM0b+adUTEvbs1PEaH2w==", "2.1.3": "sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==" };
		const pnpmLock = (aMs, bMs) => `lockfileVersion: '9.0'

importers:

  packages/a:
    dependencies:
      ms:
        specifier: ^2.1.0
        version: ${aMs}

  packages/b:
    dependencies:
      ms:
        specifier: ^2.1.0
        version: ${bMs}

packages:

${[...new Set([aMs, bMs])].sort().map((v) => `  ms@${v}:\n    resolution: {integrity: ${integrity[v]}}\n`).join("\n")}
snapshots:

${[...new Set([aMs, bMs])].sort().map((v) => `  ms@${v}: {}\n`).join("\n")}`;
		g("init", "-q", "-b", "main");
		put("package.json", { name: "mono", private: true });
		put("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
		put("packages/a/package.json", { name: "a", dependencies: { ms: "^2.1.0" }, devDependencies: { typescript: "catalog:" } });
		put("packages/b/package.json", { name: "b", dependencies: { ms: "^2.1.0" } });
		put("pnpm-lock.yaml", pnpmLock("2.1.2", "2.1.2"));
		const v1 = commit("1");
		put("pnpm-lock.yaml", pnpmLock("2.1.2", "2.1.3"));
		const v2 = commit("b's ms");
		put("pnpm-lock.yaml", pnpmLock("2.1.3", "2.1.3"));
		const v3 = commit("a's ms");
		put("packages/a/package.json", { name: "a", dependencies: { ms: "^2.1.3" }, devDependencies: { typescript: "catalog:" } });
		const v4 = commit("stale lockfile");
		const pkg = { repo: MONO, path: "packages/a" };
		const label = pnpmSliceLabel(pkg);
		assert.deepEqual(watchedChanges(up, pkg, v1, v2), { watched: ["packages/a", label], changed: [] }, "another package's bump is not a's");
		assert.deepEqual(watchedChanges(up, pkg, v2, v3).changed, [label]);
		assert.deepEqual(watchedChanges(up, pkg, null, v1).changed, ["packages/a", label], "a first audit covers it");
		assert.deepEqual(watchedChanges(up, pkg, v3, v4).changed, ["packages/a", label], "a lockfile pi-lockfile would refuse counts as a change");
		assert.deepEqual(watchedChanges(up, { repo: MONO, path: "packages/b" }, v2, v3).changed, [], "b's part did not change");
		const out = join(up, "..", `${up.split("/").pop()}-scan`);
		assert.throws(() => depsLock(up, "packages/a", out), /refuses to install packages\/a from pnpm-lock.yaml: .*out of date/, "the working tree is at the stale commit");
		g("checkout", "-q", v3);
		assert.equal(depsLock(up, "packages/a", out), true);
		assert.deepEqual(JSON.parse(readFileSync(join(out, "package.json"), "utf-8")).dependencies, { ms: "2.1.3" });
		assert.equal(JSON.parse(readFileSync(join(out, "package-lock.json"), "utf-8")).packages["node_modules/ms"].integrity, integrity["2.1.3"]);
		rmSync(out, { recursive: true, force: true });
		rmSync(up, { recursive: true, force: true });
	});
});

describe("following release tags", () => {
	it("accepts a tag pattern in watch.json", () => {
		const w = (tags) => () => parseWatch({ watchVersion: 1, packages: [{ repo: PKG, track: "main", tags, lockfiles: ["base.json"] }] });
		assert.doesNotThrow(w("v*"));
		assert.throws(w("v[0-9]*"), /"tags" must be a tag pattern/);
		assert.throws(w(true), /"tags" must be a tag pattern/);
	});
	it("picks the newest matching tag by version, and the commit an annotated tag points at", () => {
		assert.deepEqual(["v1.10.0", "v1.9.2", "v1.10.0-rc.10", "v1.10.0-rc.2"].sort(compareVersions), ["v1.9.2", "v1.10.0-rc.2", "v1.10.0-rc.10", "v1.10.0"]);
		const out = [`${A}\trefs/tags/v1.2.0`, `${B}\trefs/tags/v1.10.0`, `${C}\trefs/tags/v1.10.0^{}`, `${A}\trefs/tags/nightly`].join("\n");
		assert.deepEqual(newestTag(out, "v*"), { tag: "v1.10.0", commit: C });
		assert.deepEqual(newestTag(out, "v1.2.*"), { tag: "v1.2.0", commit: A });
		assert.equal(newestTag(out, "release-*"), undefined);
		// One monorepo, one tag series per package; digits in a package name are not the version.
		const mono = [`${A}\trefs/tags/pi-s3-v0.9.0`, `${B}\trefs/tags/pi-s3-v0.10.0`, `${C}\trefs/tags/pi-s4-v9.0.0`, `${C}\trefs/tags/pi-s3-extra-v5.0.0`].join("\n");
		assert.deepEqual(newestTag(mono, "pi-s3-v*"), { tag: "pi-s3-v0.10.0", commit: B });
	});
});
