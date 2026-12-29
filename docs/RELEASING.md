# Releasing

After CI passes on Ubuntu with Node.js 24, semantic-release uses Conventional Commits on `main` since the previous tag to determine the next version.

| Commit | Release |
| --- | --- |
| `fix:` or `perf:` | Patch |
| `feat:` | Minor |
| `feat!:` or a `BREAKING CHANGE:` footer | Major |
| `docs:`, `test:`, or `ci:` | No release by default |

The first release is `v1.0.0`. The release job updates the package manifest and lockfile, generates [CHANGELOG.md](../CHANGELOG.md), commits the release with `[skip ci]`, and creates the tag and GitHub Release with generated notes. npm hosts the installable package.

## npm publishing

GitHub Releases are generated even without npm credentials. To enable npm publishing with provenance, configure a repository secret named `NPM_TOKEN` with permission to publish the package. Alternatively, configure an npm Trusted Publisher for `d0kur0/tg-yolo-cli`, workflow `ci.yml`, and set the repository variable `NPM_TRUSTED_PUBLISHER` to `true`. Trusted Publishing requires an existing package.

To publish a version already on GitHub, dispatch the manual workflow after setting `NPM_TOKEN`. An omitted `ref` selects the latest GitHub Release. The workflow verifies, builds, and publishes from that tag.

```sh
gh workflow run publish.yml --repo d0kur0/tg-yolo-cli -f ref=v1.0.0
```

For OIDC on the manual workflow, configure npm to trust `publish.yml` for the package.
