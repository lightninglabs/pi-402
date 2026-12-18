#!/usr/bin/env bash
#
# build-wasm.sh builds the embedded wallet's WASM bundle at the Wavelength
# commit pinned in wasm.lock, the same way every time, and leaves it in
# <outdir>. Stage the result with scripts/stage-wasm.sh <outdir>.
#
#   scripts/build-wasm.sh <outdir>            build the pinned commit
#   scripts/build-wasm.sh <outdir> <commit>   build another, to move the pin
#
# It refuses a commit that is neither on the repository's main branch nor
# the target of one of its v* release tags. GitHub serves a fork's commits
# from the parent repository's URL, so fetching by hash alone does not show
# the commit was ever merged. Release candidates are tagged on release
# branches, not on main, which is why a tag also counts.
#
# The bytes depend on more than the commit, so this fixes the rest:
#
#   - A fresh clone holding only the pinned commit, with no tags. Go stamps
#     the main module's version from the tags it can see, so a checkout with
#     a different set of tags builds a different binary.
#   - The Go toolchain named by the pinned go.mod (its toolchain line, else
#     its go line), never whatever go happens to be installed.
#   - -trimpath (set by `make wasm-wallet`), so the clone's path is not in
#     the output.
#
# Two runs, with cold build caches in different directories, then give the
# same bytes for every shipped file, the hashes in wasm.lock.

set -euo pipefail

# Run under `git rebase -x` or a hook, git exports variables that point at
# the caller's repository. Every git command here works on its own temp
# clones, so drop them.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY \
	GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX

if [[ $# -lt 1 || $# -gt 2 ]]; then
	echo "usage: $0 <outdir> [commit]" >&2
	exit 2
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$1"

read -r repo commit < <(node -e '
	const lock = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
	console.log(lock.repository, lock.commit);
' "$root/wasm.lock")
commit="${2:-$commit}"

if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
	echo "error: $commit is not a full lowercase hex commit" >&2
	exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# A release tag that points at the commit. For an annotated tag, ls-remote
# lists the commit on the tag's ^{} line.
tag="$(git ls-remote --tags "$repo" 'refs/tags/v*' |
	awk -v c="$commit" '$1 == c { sub("^refs/tags/", "", $2); sub("\\^\\{\\}$", "", $2); print $2; exit }')"

if [[ -n "$tag" ]]; then
	echo "checked $commit is release tag $tag of $repo"
else
	# Fetch main's commits only (no trees or blobs) in a repo of their own,
	# so the build clone below stays exactly as it was.
	git -C "$work" init -q main
	git -C "$work/main" fetch -q --no-tags --filter=tree:0 "$repo" -- refs/heads/main
	if ! git -C "$work/main" merge-base --is-ancestor "$commit" FETCH_HEAD 2>/dev/null; then
		echo "error: $commit is neither on the main branch of $repo nor a v* release tag there" >&2
		exit 1
	fi
	echo "checked $commit is on the main branch of $repo"
fi

src="$work/src"
git -C "$work" init -q src
git -C "$src" remote add origin "$repo"
git -C "$src" fetch -q --no-tags --depth=1 origin -- "$commit"
git -C "$src" -c advice.detachedHead=false checkout -q FETCH_HEAD

toolchain="$(cd "$src" && go mod edit -json | node -e '
	const mod = JSON.parse(require("fs").readFileSync(0, "utf8"));
	console.log(mod.Toolchain ?? `go${mod.Go}`);
')"

echo "building $repo at $commit with $toolchain"
# DOCKER=true: the Makefile asks docker for its version when it loads, which
# the wasm target never uses and which can hang without a running daemon.
GOTOOLCHAIN="$toolchain" make -C "$src" DOCKER=true wasm-wallet

mkdir -p "$out"
cp -R "$src/bin/wasm/." "$out/"
echo "built the bundle into $out"
