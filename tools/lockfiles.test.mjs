import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

const repoDir = mkdtempSync(join(tmpdir(), "lockfiles-test-"));
process.env.LOCKFILES_ROOT = repoDir;
// record() commits with plain git: give it an identity on machines without one (CI).
Object.assign(process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" });
const { changeViolations, record, verify } = await import("./lockfiles.mjs");

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const PKG = "github.com/acme/pi-tools";
const OTHER = "github.com/acme/other";

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" };
const git = (...args) => execFileSync("git", args, { cwd: repoDir, env, encoding: "utf-8" }).trim();
const write = (f, v) => writeFileSync(join(repoDir, f), typeof v === "string" ? v : `${JSON.stringify(v, null, 2)}\n`);
const read = (f) => JSON.parse(readFileSync(join(repoDir, f), "utf-8"));

const watch = (lastReview) => ({
	watchVersion: 1,
	packages: [
		{ repo: PKG, track: "main", lockfiles: ["base.json"], ...(lastReview ? { lastReview } : {}) },
		{ repo: OTHER, track: "main", lockfiles: ["base.json"] },
	],
});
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
	const review = (commit, verdict, base = null) => ({ commit, base, verdict, date: "2026-12-16" });
	const beforeFiles = { "watch.json": watch(), "base.json": lock({ source: `git:${OTHER}@${A}` }) };

	it("accepts a first approval that adds exactly {source}", () => {
		const after = { "watch.json": watch(review(B, "approved")), "base.json": lock({ source: `git:${OTHER}@${A}` }, { source: `git:${PKG}@${B}` }) };
		assert.deepEqual(changeViolations(PKG, beforeFiles, after, ["watch.json", "base.json"]), []);
	});
	it("rejects a pin moved without approval, to another commit, or for another package", () => {
		const escalatedButPinned = { "watch.json": watch(review(B, "escalated")), "base.json": lock({ source: `git:${OTHER}@${A}` }, { source: `git:${PKG}@${B}` }) };
		assert.match(changeViolations(PKG, beforeFiles, escalatedButPinned, ["watch.json", "base.json"]).join("\n"), /verdict is escalated/);
		const wrongCommit = { "watch.json": watch(review(B, "approved")), "base.json": lock({ source: `git:${OTHER}@${A}` }, { source: `git:${PKG}@${C}` }) };
		assert.match(changeViolations(PKG, beforeFiles, wrongCommit, ["watch.json", "base.json"]).join("\n"), /must be exactly/);
		const otherMoved = { "watch.json": watch(review(B, "approved")), "base.json": lock({ source: `git:${OTHER}@${C}` }, { source: `git:${PKG}@${B}` }) };
		assert.match(changeViolations(PKG, beforeFiles, otherMoved, ["watch.json", "base.json"]).join("\n"), /changed, but this audit is for/);
	});
	it("rejects other files, unwatched entries and extra fields", () => {
		const after = { "watch.json": watch(review(B, "approved")), "base.json": lock({ source: `git:${OTHER}@${A}` }, { source: `git:${PKG}@${B}`, allowBuilds: ["x"] }) };
		const v = changeViolations(PKG, beforeFiles, after, ["watch.json", "base.json", "README.md"]).join("\n");
		assert.match(v, /README.md changed/);
		assert.match(v, /must be exactly/);
		const unwatched = { "watch.json": watch(review(B, "approved")), "base.json": lock({ source: `git:${OTHER}@${A}` }, { source: `git:${PKG}@${B}` }, { source: `git:github.com/evil/x@${C}` }) };
		assert.match(changeViolations(PKG, beforeFiles, unwatched, ["watch.json", "base.json"]).join("\n"), /added or removed/);
	});
	it("rejects a lastReview.base that is not the old pin", () => {
		const after = { "watch.json": watch(review(B, "escalated", C)), "base.json": beforeFiles["base.json"] };
		assert.match(changeViolations(PKG, beforeFiles, after, ["watch.json"]).join("\n"), /lastReview.base/);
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
		assert.deepEqual(read("watch.json").packages[0].lastReview, { commit: C, base: B, verdict: "escalated", date: "2026-12-17" });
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
		const w = read("watch.json");
		w.packages[0].lastReview = { commit: A, base: B, verdict: "approved", date: "2026-12-18" };
		write("watch.json", w);
		git("commit", "-q", "-am", "sneaky", "-m", `Lockfile-Audit: ${PKG}`);
		const [r] = verify(start, "HEAD");
		assert.ok(r.violations.length > 0);
		git("reset", "-q", "--hard", start);
	});
	it("refuses to record into a dirty tree or for an unwatched package", () => {
		assert.throws(() => record({ repo: "github.com/x/y", commit: A, verdict: "approved", reason: "r", offline: true, skipValidate: true }), /not in watch.json/);
		write("README.md", "changed\n");
		assert.throws(() => record({ repo: PKG, commit: A, verdict: "approved", reason: "r", offline: true, skipValidate: true }), /not clean/);
		git("checkout", "--", "README.md");
	});
});
