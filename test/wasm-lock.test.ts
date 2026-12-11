import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	compareBundle,
	lockFromBundle,
	REQUIRED_FILES,
	readBundle,
	readGoBuildInfo,
	readLock,
	validateLock,
	type WasmLock,
	writeLock,
} from "../scripts/wasm-lock.ts";

const REPO = "https://github.com/lightninglabs/wavelength";
const PINNED = "ea8b899fe24dce38e4400fbcfcd4dbf8131a003c";
const OTHER = "1111111111111111111111111111111111111111";
const scriptsDir = join(import.meta.dirname, "..", "scripts");

// tempDir makes a directory that is removed once every test has run.
const temps: string[] = [];
after(() => {
	for (const dir of temps) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

// The files `make wasm-wallet` leaves in bin/wasm that pi-402 ships, as
// listed in stage-wasm.sh.
const GLUE = [
	"wasm_exec.js",
	"sqlite3.js",
	"sqlite3.wasm",
	"sqlite-bridge.js",
	"sqlite-worker.js",
	"sqlite-node-vfs.js",
];

// fakeWasm builds a stand-in for wavewalletdk.wasm. Like the real binary, it
// holds Go's module info text between the runtime.modinfo markers, somewhere
// in the middle of other bytes. A null modified leaves the vcs.modified line
// out.
function fakeWasm(revision: string, modified: boolean | null = false): Buffer {
	const modinfo = [
		"path\tgithub.com/lightninglabs/wavelength/cmd/wavewalletdk-wasm",
		"mod\tgithub.com/lightninglabs/wavelength\tv0.0.0-20261112075734-ea8b899fe24d\t",
		"build\t-buildmode=exe",
		"build\tGOARCH=wasm",
		"build\tGOOS=js",
		"build\tvcs=git",
		`build\tvcs.revision=${revision}`,
		"build\tvcs.time=2026-11-12T07:57:34Z",
		...(modified === null ? [] : [`build\tvcs.modified=${modified}`]),
		"",
	].join("\n");

	return Buffer.concat([
		Buffer.from("\0asm\x01\0\0\0", "latin1"),
		Buffer.alloc(4096, 0xa7),
		Buffer.from("3077af0c9274080241e1c107e6d618e6", "hex"),
		Buffer.from(modinfo),
		Buffer.from("f932433186182072008242104116d8f2", "hex"),
		Buffer.alloc(4096, 0x5c),
	]);
}

// fakeBuild writes a bin/wasm directory as `make wasm-wallet` leaves it,
// including the gzip copy that pi-402 does not ship.
function fakeBuild(revision: string, opts: { modified?: boolean | null; glue?: string } = {}): string {
	const dir = tempDir("pi402-wasm-build-");
	writeFileSync(join(dir, "wavewalletdk.wasm"), fakeWasm(revision, opts.modified));
	writeFileSync(join(dir, "wavewalletdk.wasm.gz"), "not shipped");
	for (const name of GLUE) {
		writeFileSync(join(dir, name), `// ${name} ${opts.glue ?? "v1"}\n`);
	}

	return dir;
}

// stagedBundle is a fake build as stage-wasm.sh lays it out in ./wasm.
function stagedBundle(revision: string, opts: { modified?: boolean | null; glue?: string } = {}): string {
	const build = fakeBuild(revision, opts);
	rmSync(join(build, "wavewalletdk.wasm.gz"));
	writeFileSync(join(build, "package.json"), '{"type":"commonjs"}\n');
	return build;
}

function pinned(): { dir: string; lock: WasmLock } {
	const dir = stagedBundle(PINNED);
	return { dir, lock: lockFromBundle(REPO, readBundle(dir)) };
}

test("readGoBuildInfo reads the commit and the modified flag", () => {
	assert.deepEqual(readGoBuildInfo(fakeWasm(PINNED)), { revision: PINNED, modified: false });
	assert.deepEqual(readGoBuildInfo(fakeWasm(OTHER, true)), { revision: OTHER, modified: true });
	assert.deepEqual(readGoBuildInfo(Buffer.from("no module info here")), {});
});

test("compareBundle accepts the bundle the lock pins", () => {
	const { dir, lock } = pinned();
	assert.equal(lock.commit, PINNED);
	assert.deepEqual(Object.keys(lock.files).sort(), [...GLUE, "package.json", "wavewalletdk.wasm"].sort());
	assert.deepEqual(compareBundle(lock, readBundle(dir)), []);
});

test("compareBundle refuses a file whose bytes changed", () => {
	const { dir, lock } = pinned();
	writeFileSync(join(dir, "sqlite-bridge.js"), "// sqlite-bridge.js v2\n");
	const problems = compareBundle(lock, readBundle(dir));
	assert.equal(problems.length, 1);
	assert.match(problems[0]!, /^sqlite-bridge\.js has sha256 /);
});

test("compareBundle refuses a missing file", () => {
	const { dir, lock } = pinned();
	rmSync(join(dir, "wasm_exec.js"));
	assert.deepEqual(compareBundle(lock, readBundle(dir)), ["wasm_exec.js is missing"]);
});

test("compareBundle refuses a file the lock does not list", () => {
	const { dir, lock } = pinned();
	writeFileSync(join(dir, "extra.js"), "// not in the lock\n");
	assert.deepEqual(compareBundle(lock, readBundle(dir)), ["extra.js is not in wasm.lock"]);
});

test("compareBundle refuses a directory where a file should be", () => {
	const { dir, lock } = pinned();
	mkdirSync(join(dir, "nested"));
	assert.deepEqual(compareBundle(lock, readBundle(dir)), ["nested is not in wasm.lock"]);
});

test("compareBundle refuses a binary built from another commit", () => {
	// The lock is taken from this very bundle except for the commit, so the
	// commit is the only thing that differs.
	const dir = stagedBundle(OTHER);
	const lock = { ...lockFromBundle(REPO, readBundle(dir)), commit: PINNED };
	assert.deepEqual(compareBundle(lock, readBundle(dir)), [
		`wavewalletdk.wasm is built from ${OTHER}, wasm.lock pins ${PINNED}`,
	]);
});

test("compareBundle refuses a binary built with local changes", () => {
	const dir = stagedBundle(PINNED, { modified: true });
	const bundle = readBundle(dir);
	const lock: WasmLock = { repository: REPO, commit: PINNED, files: bundle.files };
	assert.deepEqual(compareBundle(lock, bundle), ["wavewalletdk.wasm is built from a tree with local changes"]);
});

test("compareBundle refuses a lock with no files", () => {
	const dir = tempDir("pi402-wasm-empty-");
	const problems = compareBundle({ repository: REPO, commit: PINNED, files: {} }, readBundle(dir));
	assert.ok(problems.includes("wasm.lock lists no files"), problems.join("\n"));
});

test("lockFromBundle refuses a build with local changes or no commit", () => {
	assert.throws(
		() => lockFromBundle(REPO, readBundle(stagedBundle(PINNED, { modified: true }))),
		/built from a tree with local changes/,
	);

	const dir = stagedBundle(PINNED);
	writeFileSync(join(dir, "wavewalletdk.wasm"), "no module info");
	assert.throws(() => lockFromBundle(REPO, readBundle(dir)), /names no source commit/);
});

test("the committed wasm.lock pins a full commit and a SHA-256 per file", () => {
	const lock = readLock(join(import.meta.dirname, "..", "wasm.lock"));
	assert.equal(lock.repository, REPO);
	assert.match(lock.commit, /^[0-9a-f]{40}$/);
	assert.ok(Object.keys(lock.files).length > 0);
	for (const [name, hash] of Object.entries(lock.files)) {
		assert.match(hash, /^[0-9a-f]{64}$/, name);
	}
});

// checkout copies the scripts into a fresh directory laid out like the
// repo, with a wasm.lock pinning a fake build, so stage-wasm.sh runs against
// it and not against the real ./wasm.
function checkout(): { root: string; build: string } {
	const root = tempDir("pi402-wasm-repo-");
	mkdirSync(join(root, "scripts"));
	for (const name of ["stage-wasm.sh", "wasm-lock.ts", "wasm-lock-cli.ts"]) {
		copyFileSync(join(scriptsDir, name), join(root, "scripts", name));
	}

	const build = fakeBuild(PINNED);
	const staged = stagedBundle(PINNED);
	writeLock(join(root, "wasm.lock"), lockFromBundle(REPO, readBundle(staged)));
	return { root, build };
}

function stage(root: string, ...args: string[]): { status: number | null; stderr: string } {
	const result = spawnSync("bash", [join(root, "scripts", "stage-wasm.sh"), ...args], { encoding: "utf8" });
	return { status: result.status, stderr: result.stderr };
}

test("stage-wasm.sh stages a build of the pinned commit and --verify accepts it", () => {
	const { root, build } = checkout();
	const lockBefore = readFileSync(join(root, "wasm.lock"), "utf8");

	assert.equal(stage(root, build).status, 0);
	assert.deepEqual(readdirSync(join(root, "wasm")).sort(), [...GLUE, "package.json", "wavewalletdk.wasm"].sort());
	assert.equal(readFileSync(join(root, "wasm.lock"), "utf8"), lockBefore);
	assert.equal(stage(root, "--verify").status, 0);
});

test("stage-wasm.sh refuses a build of another commit unless asked to re-pin", () => {
	const { root, build } = checkout();
	assert.equal(stage(root, build).status, 0);
	const lockBefore = readFileSync(join(root, "wasm.lock"), "utf8");

	const other = fakeBuild(OTHER, { glue: "v2" });
	const refused = stage(root, other);
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /--update-lock/);
	// Neither the staged bundle nor the lock moved.
	assert.equal(readFileSync(join(root, "wasm.lock"), "utf8"), lockBefore);
	assert.equal(readFileSync(join(root, "wasm", "sqlite3.js"), "utf8"), "// sqlite3.js v1\n");
	assert.equal(stage(root, "--verify").status, 0);

	assert.equal(stage(root, "--update-lock", other).status, 0);
	assert.equal(readLock(join(root, "wasm.lock")).commit, OTHER);
	assert.equal(readFileSync(join(root, "wasm", "sqlite3.js"), "utf8"), "// sqlite3.js v2\n");
	assert.equal(stage(root, "--verify").status, 0);
});

test("stage-wasm.sh refuses a build of the pinned commit whose bytes differ", () => {
	const { root } = checkout();
	const result = stage(root, fakeBuild(PINNED, { glue: "patched" }));
	assert.equal(result.status, 1);
	assert.match(result.stderr, /has sha256/);
});

test("stage-wasm.sh --verify refuses a changed, missing or extra file", () => {
	const { root, build } = checkout();
	assert.equal(stage(root, build).status, 0);
	const wasm = join(root, "wasm");

	writeFileSync(join(wasm, "extra.js"), "// extra\n");
	assert.equal(stage(root, "--verify").status, 1);
	rmSync(join(wasm, "extra.js"));
	assert.equal(stage(root, "--verify").status, 0);

	const glue = readFileSync(join(wasm, "wasm_exec.js"));
	writeFileSync(join(wasm, "wasm_exec.js"), "// changed\n");
	assert.equal(stage(root, "--verify").status, 1);
	writeFileSync(join(wasm, "wasm_exec.js"), glue);
	assert.equal(stage(root, "--verify").status, 0);

	rmSync(join(wasm, "package.json"));
	assert.equal(stage(root, "--verify").status, 1);
});

test("stage-wasm.sh --verify fails when nothing is staged", () => {
	const { root } = checkout();
	const result = stage(root, "--verify");
	assert.equal(result.status, 1);
	assert.match(result.stderr, /does not exist/);
});

for (const name of ["toString", "constructor", "hasOwnProperty", "__proto__"]) {
	test(`compareBundle refuses an extra file named ${name}`, () => {
		const { dir, lock } = pinned();
		writeFileSync(join(dir, name), "not in the lock\n");
		assert.deepEqual(compareBundle(lock, readBundle(dir)), [`${name} is not in wasm.lock`]);
	});
}

test("compareBundle refuses a lock whose files map has a prototype", () => {
	// A lock built by hand rather than by readLock: a file named toString
	// must still not match Object.prototype.toString.
	const { dir, lock } = pinned();
	writeFileSync(join(dir, "toString"), "not in the lock\n");
	const plain: WasmLock = { ...lock, files: { ...lock.files } };
	assert.deepEqual(compareBundle(plain, readBundle(dir)), ["toString is not in wasm.lock"]);
});

test("compareBundle reports a locked file named constructor as missing from a plain bundle", () => {
	const { dir, lock } = pinned();
	const bundle = readBundle(dir);
	const plain = { ...bundle, files: { ...bundle.files } };
	const files = Object.assign(Object.create(null), lock.files, { constructor: "ab".repeat(32) });
	assert.deepEqual(compareBundle({ ...lock, files }, plain), ["constructor is missing"]);
});

test("compareBundle refuses a directory or symlink even if the lock has an empty hash for it", () => {
	const { dir, lock } = pinned();
	mkdirSync(join(dir, "extra"));
	writeFileSync(join(dir, "extra", "anything.js"), "unpinned\n");
	symlinkSync(join(dir, "wasm_exec.js"), join(dir, "link.js"));
	const files = Object.assign(Object.create(null), lock.files, { extra: "", "link.js": "" });
	assert.deepEqual(compareBundle({ ...lock, files }, readBundle(dir)), [
		"extra is not a regular file",
		"link.js is not a regular file",
	]);
});

test("compareBundle refuses a binary that does not say whether its tree was clean", () => {
	const dir = stagedBundle(PINNED, { modified: null });
	const bundle = readBundle(dir);
	assert.deepEqual(bundle.build, { revision: PINNED });
	const lock: WasmLock = { repository: REPO, commit: PINNED, files: bundle.files };
	assert.deepEqual(compareBundle(lock, bundle), ["wavewalletdk.wasm does not say whether its tree had local changes"]);
	assert.throws(() => lockFromBundle(REPO, bundle), /does not say whether its tree had local changes/);
});

test("lockFromBundle refuses a directory or a missing required file", () => {
	const withDir = stagedBundle(PINNED);
	mkdirSync(join(withDir, "nested"));
	assert.throws(() => lockFromBundle(REPO, readBundle(withDir)), /nested is not a regular file/);

	const pruned = stagedBundle(PINNED);
	rmSync(join(pruned, "sqlite-node-vfs.js"));
	assert.throws(() => lockFromBundle(REPO, readBundle(pruned)), /sqlite-node-vfs\.js is missing/);
});

test("validateLock refuses a malformed or pruned lock", () => {
	const { lock } = pinned();
	const good = { repository: REPO, commit: PINNED, files: { ...lock.files } };
	assert.equal(validateLock(good, "lock").commit, PINNED);

	const cases: [string, unknown, RegExp][] = [
		["null", null, /needs a repository/],
		["no repository", { ...good, repository: 1 }, /needs a repository/],
		["short commit", { ...good, commit: PINNED.slice(0, 12) }, /full lowercase hex commit/],
		["uppercase commit", { ...good, commit: PINNED.toUpperCase() }, /full lowercase hex commit/],
		["files null", { ...good, files: null }, /needs a files object/],
		["files array", { ...good, files: [] }, /needs a files object/],
		["files string", { ...good, files: "x" }, /needs a files object/],
		["empty hash", { ...good, files: { ...good.files, extra: "" } }, /no valid sha256 for extra/],
		["short hash", { ...good, files: { ...good.files, "wasm_exec.js": "abc" } }, /no valid sha256 for wasm_exec\.js/],
		["number hash", { ...good, files: { ...good.files, "sqlite3.js": 7 } }, /no valid sha256 for sqlite3\.js/],
	];
	for (const [label, value, error] of cases) {
		assert.throws(() => validateLock(value, "lock"), error, label);
	}

	for (const name of REQUIRED_FILES) {
		const files = { ...good.files };
		delete files[name];
		assert.throws(() => validateLock({ ...good, files }, "lock"), new RegExp(`does not pin ${name}`), name);
	}
});

test("readLock returns a files map with no prototype", () => {
	const { lock } = pinned();
	const path = join(tempDir("pi402-wasm-lockfile-"), "wasm.lock");
	writeLock(path, lock);
	assert.equal(Object.getPrototypeOf(readLock(path).files), null);
});

test("REQUIRED_FILES is stage-wasm.sh's ASSETS plus package.json", () => {
	const script = readFileSync(join(scriptsDir, "stage-wasm.sh"), "utf8");
	const assets = /^ASSETS=\(\n([^)]*)\)/m.exec(script)?.[1];
	assert.ok(assets, "ASSETS not found in stage-wasm.sh");
	const names = assets
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	assert.deepEqual([...names, "package.json"].sort(), [...REQUIRED_FILES].sort());
});

test("stage-wasm.sh --verify refuses an extra wasm/toString or wasm/__proto__", () => {
	const { root, build } = checkout();
	assert.equal(stage(root, build).status, 0);

	for (const name of ["toString", "__proto__"]) {
		writeFileSync(join(root, "wasm", name), "not in the lock\n");
		const result = stage(root, "--verify");
		assert.equal(result.status, 1, name);
		assert.match(result.stderr, new RegExp(`${name} is not in wasm.lock`));
		rmSync(join(root, "wasm", name));
	}
	assert.equal(stage(root, "--verify").status, 0);
});

test("stage-wasm.sh --verify refuses a pruned wasm.lock", () => {
	const { root, build } = checkout();
	assert.equal(stage(root, build).status, 0);

	const lock = readLock(join(root, "wasm.lock"));
	delete lock.files["sqlite-node-vfs.js"];
	writeLock(join(root, "wasm.lock"), lock);
	rmSync(join(root, "wasm", "sqlite-node-vfs.js"));

	const result = stage(root, "--verify");
	assert.equal(result.status, 1);
	assert.match(result.stderr, /does not pin sqlite-node-vfs\.js/);
});

test("stage-wasm.sh names the asset a build is missing", () => {
	const { root } = checkout();
	const build = fakeBuild(PINNED);
	rmSync(join(build, "sqlite-node-vfs.js"));
	const result = stage(root, build);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /is missing sqlite-node-vfs\.js; rebuild with/);
});

test("stage-wasm.sh --verify takes no other argument", () => {
	const { root, build } = checkout();
	assert.equal(stage(root, build).status, 0);
	const result = stage(root, "--verify", build);
	assert.equal(result.status, 2);
	assert.match(result.stderr, /usage:/);
});

// gitEnv runs git without the user's config, so test commits and tags are
// not signed and no hooks run. It drops every GIT_* variable first: under
// `git rebase -x` git exports GIT_DIR, and a test git command would then act
// on the repository running the tests instead of its temp directory.
const gitEnv = {
	...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_AUTHOR_NAME: "test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "test",
	GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(dir: string, ...args: string[]): string {
	const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: gitEnv });
	assert.equal(result.status, 0, result.stderr);
	return result.stdout.trim();
}

// upstream builds a repository standing in for Wavelength: two commits on
// main, a release branch with a v* tag, and a commit no branch or tag holds,
// like a fork's commit served through the parent's URL.
function upstream(): { url: string; onMain: string; tagged: string; untagged: string; loose: string } {
	const dir = tempDir("pi402-wasm-upstream-");
	git(dir, "init", "-q", "-b", "main");
	git(dir, "commit", "-q", "--allow-empty", "-m", "one");
	const onMain = git(dir, "rev-parse", "HEAD");
	git(dir, "commit", "-q", "--allow-empty", "-m", "two");

	git(dir, "checkout", "-q", "-b", "v1.x-branch", onMain);
	git(dir, "commit", "-q", "--allow-empty", "-m", "release");
	const tagged = git(dir, "rev-parse", "HEAD");
	git(dir, "tag", "-a", "v1.0.0-rc1", "-m", "v1.0.0-rc1");
	git(dir, "commit", "-q", "--allow-empty", "-m", "after the tag");
	const untagged = git(dir, "rev-parse", "HEAD");
	git(dir, "tag", "release-candidate");

	git(dir, "checkout", "-q", "--detach", onMain);
	git(dir, "commit", "-q", "--allow-empty", "-m", "fork");
	const loose = git(dir, "rev-parse", "HEAD");
	git(dir, "checkout", "-q", "main");

	return { url: `file://${dir}`, onMain, tagged, untagged, loose };
}

// buildWasm runs build-wasm.sh from a checkout whose wasm.lock points at the
// given repository. Only the checks before the build matter here: the fake
// repository has nothing to build, so a commit that passes them fails later.
function buildWasm(url: string, commit: string): { status: number | null; stdout: string; stderr: string } {
	const root = tempDir("pi402-wasm-build-repo-");
	mkdirSync(join(root, "scripts"));
	copyFileSync(join(scriptsDir, "build-wasm.sh"), join(root, "scripts", "build-wasm.sh"));
	writeFileSync(join(root, "wasm.lock"), JSON.stringify({ repository: url, commit: PINNED, files: {} }));
	const result = spawnSync("bash", [join(root, "scripts", "build-wasm.sh"), join(root, "out"), commit], {
		encoding: "utf8",
		env: gitEnv,
	});
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("build-wasm.sh refuses a commit that is not a full hex hash", () => {
	const { url } = upstream();
	for (const commit of ["main", "--upload-pack=touch", PINNED.slice(0, 12), PINNED.toUpperCase()]) {
		const result = buildWasm(url, commit);
		assert.equal(result.status, 1, commit);
		assert.match(result.stderr, /is not a full lowercase hex commit/, commit);
	}
});

test("build-wasm.sh accepts a commit on main or a v* release tag", () => {
	const { url, onMain, tagged } = upstream();
	assert.match(buildWasm(url, onMain).stdout, new RegExp(`checked ${onMain} is on the main branch`));
	assert.match(buildWasm(url, tagged).stdout, new RegExp(`checked ${tagged} is release tag v1\\.0\\.0-rc1`));
});

test("build-wasm.sh refuses a commit on neither main nor a v* release tag", () => {
	const { url, untagged, loose } = upstream();
	for (const commit of [untagged, loose]) {
		const result = buildWasm(url, commit);
		assert.equal(result.status, 1, commit);
		assert.doesNotMatch(result.stdout, /^checked/m);
		assert.match(result.stderr, /is neither on the main branch .* nor a v\* release tag there/);
	}
});

test("build-wasm.sh ignores a GIT_DIR it inherits", () => {
	// A bystander repository that GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE
	// point at, as they do when the script runs under `git rebase -x`.
	const bystander = tempDir("pi402-wasm-bystander-");
	git(bystander, "init", "-q", "-b", "main");
	git(bystander, "commit", "-q", "--allow-empty", "-m", "keep");
	const config = readFileSync(join(bystander, ".git", "config"), "utf8");
	const head = git(bystander, "rev-parse", "HEAD");

	const { url, onMain } = upstream();
	const root = tempDir("pi402-wasm-build-repo-");
	mkdirSync(join(root, "scripts"));
	copyFileSync(join(scriptsDir, "build-wasm.sh"), join(root, "scripts", "build-wasm.sh"));
	writeFileSync(join(root, "wasm.lock"), JSON.stringify({ repository: url, commit: PINNED, files: {} }));
	const result = spawnSync("bash", [join(root, "scripts", "build-wasm.sh"), join(root, "out"), onMain], {
		encoding: "utf8",
		env: {
			...gitEnv,
			GIT_DIR: join(bystander, ".git"),
			GIT_WORK_TREE: bystander,
			GIT_INDEX_FILE: join(bystander, ".git", "index"),
		},
	});

	assert.match(result.stdout, new RegExp(`checked ${onMain} is on the main branch`), result.stderr);
	assert.equal(readFileSync(join(bystander, ".git", "config"), "utf8"), config);
	assert.equal(git(bystander, "rev-parse", "HEAD"), head);
	assert.equal(git(bystander, "symbolic-ref", "HEAD"), "refs/heads/main");
	assert.deepEqual(
		readdirSync(join(bystander, ".git")).filter((name) => name === "FETCH_HEAD"),
		[],
	);
});
