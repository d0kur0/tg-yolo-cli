# Releasing

After the CI matrix passes on `main`, semantic-release uses Conventional Commits since the previous tag to determine the next version.

| Commit | Release |
| --- | --- |
| `fix:` or `perf:` | Patch |
| `feat:` | Minor |
| `feat!:` or a `BREAKING CHANGE:` footer | Major |
| `docs:`, `test:`, or `ci:` | No release by default |

The first release is `v1.0.0`. The release job updates the package manifest and lockfile, generates [CHANGELOG.md](../CHANGELOG.md), commits the release with `[skip ci]`, and creates the tag and GitHub Release. The release includes the npm tarball and `SHA256SUMS`.

## npm publishing

GitHub Releases are generated even without npm credentials. To enable npm publishing with provenance, configure a repository secret named `NPM_TOKEN` with permission to publish the package. Alternatively, configure an npm Trusted Publisher for `d0kur0/tg-yolo-cli`, workflow `ci.yml`, and set the repository variable `NPM_TRUSTED_PUBLISHER` to `true`. Trusted Publishing requires an existing package.

To publish a version already on GitHub, dispatch the manual workflow after setting `NPM_TOKEN`. An omitted `ref` selects the latest GitHub Release. The workflow verifies the downloaded tarball and publishes that archive.

```sh
gh workflow run publish.yml --repo d0kur0/tg-yolo-cli -f ref=v1.0.0
```

For OIDC on the manual workflow, configure npm to trust `publish.yml` for the package.

## Verify a release archive

Download the tarball and checksum from the same GitHub Release, then run this command in the download directory.

```sh
sha256sum --check SHA256SUMS
```

In PowerShell, compare the hash from `Get-FileHash -Algorithm SHA256 tg-yolo-cli-1.0.0.tgz` with `SHA256SUMS`.
