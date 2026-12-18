# Releasing pi-402

The npm package ships the embedded wallet's WASM bundle under `wasm/`. The
bundle is not in git; `wasm.lock` pins it instead:

- `repository` and `commit`: the Wavelength commit the bundle is built from.
- `files`: the SHA-256 of every file in `wasm/`, including `wasm/package.json`.

`wasm.lock` ships in the package too, so anyone can check an installed bundle
against the commit it names.

## Publishing a release

Releases are published by the `Wallet bundle` workflow
(`.github/workflows/wasm.yml`), not from a laptop.

1. Bump `version` in `package.json` in a pull request and merge it.
2. Tag the merge commit on `main` `v<version>` and push the tag.
3. The `bundle` job runs the type check, lint and tests, builds the bundle at
   the pinned commit with `scripts/build-wasm.sh`, and stages it with
   `scripts/stage-wasm.sh`, which fails unless every file matches `wasm.lock`.
   It has no secrets and no OIDC token.
4. The `publish` job checks that the tagged commit is on `main` and that the
   tag matches `package.json`, checks the bundle against `wasm.lock` again, and
   runs `npm publish --provenance`. It installs no packages. The package page
   on npm links the release to this repository, the tag's commit and the
   workflow run.

## Repository and npm settings

These live outside the repository, so set them by hand:

- **The `npm-publish` environment** (Settings, Environments): limit its
  deployment branches and tags to the tag pattern `v*`, and add required
  reviewers, so every publish waits for an approval.
- **A tag ruleset** (Settings, Rules) on `refs/tags/v*`: restrict creation,
  update and deletion to maintainers, so a `v*` tag cannot be moved or pushed
  by anyone else.
- **npm credentials.** The workflow reads an `NPM_TOKEN` secret from the
  `npm-publish` environment: a granular access token with read and write on
  `@lightninglabs/pi-402` only, expiring within 90 days. Without it the publish
  job stops before it runs npm.

### Moving to trusted publishing

npm trusted publishing (OIDC) is the better option: npm accepts the workflow's
own identity, so there is no long-lived token to leak or rotate, and
provenance is added on its own. It needs npm 11.5.1 or later in the publish
job. To switch:

1. On npmjs.com, in the package settings, add a trusted publisher: GitHub
   Actions, repository `lightninglabs/pi-402`, workflow `wasm.yml`,
   environment `npm-publish`.
2. In the publish job, run `npm install -g npm@^11.5.1` (or use Node 24, which
   ships npm 11), and remove the token check and both `NODE_AUTH_TOKEN` lines.
3. Publish a release that way, then in the package settings set publishing
   access to require two-factor authentication and disallow tokens, and
   delete the `NPM_TOKEN` secret and revoke the token.

## Moving the wallet pin

To ship a newer Wavelength, build the new commit and re-pin:

```bash
scripts/build-wasm.sh /tmp/pi402-wasm <wavelength-commit>
scripts/stage-wasm.sh --update-lock /tmp/pi402-wasm
```

`--update-lock` takes the commit from the binary's Go build info, so it
refuses a build with local changes. Commit the new `wasm.lock` in its own pull
request. The workflow runs on that pull request and rebuilds the commit from
scratch; it fails if its bytes differ from the lock.

`build-wasm.sh` only builds a commit that is on Wavelength's `main` branch or
is the target of one of its `v*` release tags. GitHub serves commits from
forks and unmerged pull requests through the parent repository's URL, so a
hash alone does not show the commit was merged. Release candidates are tagged
on release branches such as `v0.2.x-branch`, which is why a tag also counts.

Without `--update-lock`, `stage-wasm.sh` refuses any bundle that does not match
`wasm.lock`: another commit, local changes, or different bytes. A bundle from
`make wasm-wallet` in an ordinary Wavelength checkout can differ from the lock
even at the pinned commit, because Go writes the module version it derives from
the checkout's tags into the binary. `build-wasm.sh` builds from a clone with
no tags, with the Go toolchain the pinned `go.mod` names, so its output
repeats.
