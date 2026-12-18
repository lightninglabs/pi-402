#!/usr/bin/env bash
#
# stage-wasm.sh copies the embedded wallet's WASM bundle into ./wasm so that it
# ships inside the npm package, and checks it against wasm.lock.
#
#   scripts/stage-wasm.sh <bin/wasm>                stage a build of the pin
#   scripts/stage-wasm.sh --update-lock <bin/wasm>  stage it and re-pin
#   scripts/stage-wasm.sh --verify                  check ./wasm only
#
# The bundle comes from `make wasm-wallet` in wavelength, which writes it to
# bin/wasm; scripts/build-wasm.sh runs that at the pinned commit. It is about
# 137 MB raw, so it is git-ignored and travels only in the npm tarball.
#
# wasm.lock pins the bundle: the Wavelength commit it is built from and the
# SHA-256 of every file in ./wasm. Staging checks the new bundle against the
# lock before it replaces ./wasm, so a build of another commit, one with local
# changes, or one whose bytes differ is refused. --update-lock is the way to
# move the pin: it stages the bundle and rewrites wasm.lock from it.
# `npm publish` runs --verify through the prepublishOnly script, so only the
# pinned bundle, with no file missing or extra, can be published.
# scripts/wasm-lock.ts does the checking.
#
# The file list below mirrors WASM_ASSETS in src/wallet.ts. Keep the two in
# step: the extension refuses to load a bundle that lacks any of them.
#
# This script also writes wasm/package.json, containing {"type":"commonjs"}.
# JSON has no comments, so the reason lives here. pi-402 declares
# "type": "module", and Node decides how to load a .js file from the nearest
# enclosing package.json. Without its own, the bundle's .js files inherit
# "module", and the SQLite worker's require() of sqlite3.js and
# sqlite-node-vfs.js then fails. That surfaces as the opaque "wasmsqlite:
# sqlite worker initialization failed: <object>". The bundle is CommonJS, so
# it has a package.json saying so. wasm/package.json is also what
# assertWasmDirIsCommonJs in src/wallet.ts looks for.

set -euo pipefail

ASSETS=(
	wasm_exec.js
	wavewalletdk.wasm
	sqlite3.js
	sqlite3.wasm
	sqlite-bridge.js
	sqlite-worker.js
	sqlite-node-vfs.js
)

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dest="$root/wasm"
lock="$root/wasm.lock"

# wasm_lock runs scripts/wasm-lock-cli.ts. Node strips its types itself.
wasm_lock() {
	node --disable-warning=ExperimentalWarning "$root/scripts/wasm-lock-cli.ts" "$@"
}

usage() {
	echo "usage: $0 [--update-lock] <path-to-wavelength-bin/wasm> | --verify" >&2
	exit 2
}

if [[ "${1:-}" == "--verify" ]]; then
	[[ $# -eq 1 ]] || usage
	if [[ ! -d "$dest" ]]; then
		echo "error: $dest does not exist" >&2
		echo "run scripts/stage-wasm.sh <path-to-wavelength-bin/wasm> first" >&2
		exit 1
	fi
	wasm_lock check "$dest" "$lock"
	exit 0
fi

update=0
if [[ "${1:-}" == "--update-lock" ]]; then
	update=1
	shift
fi

if [[ $# -ne 1 || ! -d "$1" ]]; then
	usage
fi

src="$1"

# Stage next to ./wasm and swap it in only once it checks out, so a refused
# bundle leaves the staged one as it was.
staging="$(mktemp -d "$root/.wasm-staging.XXXXXX")"
trap 'rm -rf "$staging"' EXIT

for name in "${ASSETS[@]}"; do
	if [[ ! -f "$src/$name" ]]; then
		echo "error: $src is missing $name; rebuild with \`make wasm-wallet\`" >&2
		exit 1
	fi
	cp "$src/$name" "$staging/$name"
done

printf '{"type":"commonjs"}\n' >"$staging/package.json"

if ((update)); then
	wasm_lock update "$staging" "$lock"
elif ! wasm_lock check "$staging" "$lock"; then
	echo "build the pinned commit with scripts/build-wasm.sh, or pass" >&2
	echo "--update-lock to pin this bundle instead" >&2
	exit 1
fi

rm -rf "$dest"
mv "$staging" "$dest"
chmod 755 "$dest"
echo "staged ${#ASSETS[@]} files into $dest"
