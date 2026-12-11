// wasm-lock.ts checks the staged wallet bundle against wasm.lock, the record of
// which Wavelength commit the bundle is built from and the SHA-256 of every
// file in it. scripts/stage-wasm.sh drives it:
//
//   node scripts/wasm-lock-cli.ts check <bundle-dir> <lock-file>
//   node scripts/wasm-lock-cli.ts update <bundle-dir> <lock-file>
//
// check fails unless the lock pins a full commit and a SHA-256 for every
// required file, the directory holds exactly the files the lock lists as
// regular files, each with the listed hash, and the wallet binary says it was
// built from the pinned commit with no local changes. update rewrites the lock from the
// directory, pinning the commit the binary was built from; it is how the pin
// moves on purpose.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// WASM_BINARY is the Go program in the bundle, the file whose build info
// names the commit.
export const WASM_BINARY = "wavewalletdk.wasm";

// REQUIRED_FILES is what every lock has to pin: ASSETS in stage-wasm.sh plus
// the package.json it writes. Keep the two in step.
export const REQUIRED_FILES = [
	"wasm_exec.js",
	WASM_BINARY,
	"sqlite3.js",
	"sqlite3.wasm",
	"sqlite-bridge.js",
	"sqlite-worker.js",
	"sqlite-node-vfs.js",
	"package.json",
];

const COMMIT = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

export interface WasmLock {
	// repository is the Wavelength git URL the commit lives in.
	repository: string;
	// commit is the full hash the bundle is built from.
	commit: string;
	// files maps every file in the bundle to its SHA-256, in hex. It has no
	// prototype, so a file named like an Object member is just a key.
	files: Record<string, string>;
}

// GoBuildInfo is the part of Go's embedded build info that the lock uses.
export interface GoBuildInfo {
	revision?: string;
	modified?: boolean;
}

// MODINFO_START and MODINFO_END bracket the module info text that the Go
// linker embeds in every binary (runtime.modinfo). In a wasm binary there is
// no build info header pointing at it, so it is found by these markers, the
// same ones debug/buildinfo strips.
const MODINFO_START = Buffer.from("3077af0c9274080241e1c107e6d618e6", "hex");
const MODINFO_END = Buffer.from("f932433186182072008242104116d8f2", "hex");

// readGoBuildInfo finds Go's module info in a binary and returns its VCS
// settings. It returns an empty object when the binary has none.
export function readGoBuildInfo(binary: Buffer): GoBuildInfo {
	for (let at = binary.indexOf(MODINFO_START); at >= 0; at = binary.indexOf(MODINFO_START, at + 1)) {
		const text = at + MODINFO_START.length;
		const end = binary.indexOf(MODINFO_END, text);
		if (end < 0) {
			break;
		}

		const modinfo = binary.subarray(text, end).toString("utf8");
		if (modinfo.startsWith("path\t")) {
			return parseVcsSettings(modinfo);
		}
	}

	return {};
}

// parseVcsSettings picks the vcs.revision and vcs.modified build settings out
// of the module info text, whose lines read "build\tkey=value".
function parseVcsSettings(modinfo: string): GoBuildInfo {
	const info: GoBuildInfo = {};
	for (const line of modinfo.split("\n")) {
		const [kind, setting] = line.split("\t");
		if (kind !== "build" || setting === undefined) {
			continue;
		}

		const eq = setting.indexOf("=");
		const key = setting.slice(0, eq);
		const value = setting.slice(eq + 1);
		if (key === "vcs.revision") {
			info.revision = value;
		} else if (key === "vcs.modified") {
			info.modified = value === "true";
		}
	}

	return info;
}

// Bundle is what a staged directory holds.
export interface Bundle {
	// files maps every entry in the directory to its SHA-256. An entry that
	// is not a regular file (a directory or a symlink) maps to the empty
	// string, which compareBundle always refuses.
	files: Record<string, string>;
	// build is the build info of the wallet binary, if there is one.
	build: GoBuildInfo;
}

// readBundle hashes every entry in dir and reads the wallet binary's build
// info.
export function readBundle(dir: string): Bundle {
	const files: Record<string, string> = Object.create(null);
	let build: GoBuildInfo = {};
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile()) {
			files[entry.name] = "";
			continue;
		}

		const bytes = readFileSync(join(dir, entry.name));
		files[entry.name] = createHash("sha256").update(bytes).digest("hex");
		if (entry.name === WASM_BINARY) {
			build = readGoBuildInfo(bytes);
		}
	}

	return { files, build };
}

// compareBundle lists every way the bundle differs from the lock. An empty
// list means the bundle is the one the lock pins.
export function compareBundle(lock: WasmLock, bundle: Bundle): string[] {
	const problems: string[] = [];

	const locked = Object.keys(lock.files);
	if (locked.length === 0) {
		problems.push("wasm.lock lists no files");
	}

	// Look names up as own keys only: a file named toString or __proto__ is
	// as much a file as any other.
	for (const name of locked) {
		if (!Object.hasOwn(bundle.files, name)) {
			problems.push(`${name} is missing`);
		} else if (bundle.files[name] === "") {
			problems.push(`${name} is not a regular file`);
		} else if (bundle.files[name] !== lock.files[name]) {
			problems.push(`${name} has sha256 ${bundle.files[name]}, wasm.lock says ${lock.files[name]}`);
		}
	}

	for (const name of Object.keys(bundle.files)) {
		if (!Object.hasOwn(lock.files, name)) {
			problems.push(`${name} is not in wasm.lock`);
		}
	}

	problems.push(...buildProblems(bundle.build, lock.commit));

	return problems;
}

// buildProblems checks the binary was built from the given commit with no
// local changes.
function buildProblems(build: GoBuildInfo, commit: string): string[] {
	const problems: string[] = [];
	if (build.revision === undefined) {
		problems.push(`${WASM_BINARY} names no source commit`);
	} else if (build.revision !== commit) {
		problems.push(`${WASM_BINARY} is built from ${build.revision}, wasm.lock pins ${commit}`);
	}

	// Only an explicit vcs.modified=false counts as clean.
	if (build.modified === true) {
		problems.push(`${WASM_BINARY} is built from a tree with local changes`);
	} else if (build.modified !== false) {
		problems.push(`${WASM_BINARY} does not say whether its tree had local changes`);
	}

	return problems;
}

// lockFromBundle pins the bundle: the commit its binary was built from and
// the hash of every file. It refuses a bundle that cannot be pinned.
export function lockFromBundle(repository: string, bundle: Bundle): WasmLock {
	const commit = bundle.build.revision ?? "";
	const problems = buildProblems(bundle.build, commit);
	for (const [name, hash] of Object.entries(bundle.files)) {
		if (hash === "") {
			problems.push(`${name} is not a regular file`);
		}
	}
	for (const name of REQUIRED_FILES) {
		if (!Object.hasOwn(bundle.files, name)) {
			problems.push(`${name} is missing`);
		}
	}
	if (problems.length > 0) {
		throw new Error(`cannot pin this bundle: ${problems.join("; ")}`);
	}

	const files: Record<string, string> = Object.create(null);
	for (const name of Object.keys(bundle.files).sort()) {
		files[name] = bundle.files[name]!;
	}

	return { repository, commit, files };
}

// readLock parses a lock file and refuses one that does not pin a full
// commit and a SHA-256 for every required file.
export function readLock(path: string): WasmLock {
	return validateLock(JSON.parse(readFileSync(path, "utf8")), path);
}

// validateLock checks a parsed lock and returns a copy whose files map has
// no prototype.
export function validateLock(value: unknown, source: string): WasmLock {
	const lock = value as Partial<WasmLock> | null;
	if (lock === null || typeof lock !== "object" || typeof lock.repository !== "string") {
		throw new Error(`${source} needs a repository`);
	}
	if (typeof lock.commit !== "string" || !COMMIT.test(lock.commit)) {
		throw new Error(`${source} needs a full lowercase hex commit`);
	}
	if (lock.files === null || typeof lock.files !== "object" || Array.isArray(lock.files)) {
		throw new Error(`${source} needs a files object`);
	}

	const files: Record<string, string> = Object.create(null);
	for (const [name, hash] of Object.entries(lock.files)) {
		if (typeof hash !== "string" || !SHA256.test(hash)) {
			throw new Error(`${source} has no valid sha256 for ${name}`);
		}
		files[name] = hash;
	}
	for (const name of REQUIRED_FILES) {
		if (!Object.hasOwn(files, name)) {
			throw new Error(`${source} does not pin ${name}`);
		}
	}

	return { repository: lock.repository, commit: lock.commit, files };
}

// readRepository reads only the repository from a lock file, so that update
// can re-pin a lock that no longer passes readLock.
function readRepository(path: string): string {
	const repository = (JSON.parse(readFileSync(path, "utf8")) as Partial<WasmLock> | null)?.repository;
	if (typeof repository !== "string") {
		throw new Error(`${path} needs a repository`);
	}

	return repository;
}

// writeLock writes a lock file the way the committed one is formatted.
export function writeLock(path: string, lock: WasmLock): void {
	writeFileSync(path, `${JSON.stringify(lock, null, "\t")}\n`);
}

// main runs the command line and returns the exit code.
export function main(argv: string[]): number {
	const [command, dir, lockPath] = argv;
	if ((command !== "check" && command !== "update") || !dir || !lockPath) {
		console.error("usage: wasm-lock-cli.ts check|update <bundle-dir> <lock-file>");
		return 2;
	}

	try {
		return run(command, dir, lockPath);
	} catch (err) {
		console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	}
}

function run(command: "check" | "update", dir: string, lockPath: string): number {
	const bundle = readBundle(dir);

	if (command === "update") {
		const next = validateLock(lockFromBundle(readRepository(lockPath), bundle), "the new lock");
		writeLock(lockPath, next);
		console.log(`pinned ${next.repository} at ${next.commit} in ${lockPath}`);
		return 0;
	}

	const problems = compareBundle(readLock(lockPath), bundle);
	if (problems.length > 0) {
		console.error(`error: the bundle in ${dir} does not match ${lockPath}:`);
		for (const problem of problems) {
			console.error(`  - ${problem}`);
		}
		return 1;
	}

	return 0;
}
