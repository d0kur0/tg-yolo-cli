# Releasing

After CI passes on Ubuntu with Node.js 24, semantic-release uses Conventional Commits on `main` since the previous tag to determine the next version.

| Commit | Release |
| --- | --- |
| `fix:` or `perf:` | Patch |
| `feat:` | Minor |
| `feat!:` or a `BREAKING CHANGE:` footer | Major |
| `docs:`, `test:`, or `ci:` | No release by default |

The first release is `v1.0.0`. The release job updates the package manifest and lockfile, generates [CHANGELOG.md](../CHANGELOG.md), commits the release with `[skip ci]`, and creates the tag and GitHub Release with generated notes. npm hosts the installable package.

## Bootstrap npm and enable Trusted Publishing

Publish the initial `1.0.0` package once from the verified checkout with Node.js 24. Complete npm's interactive authentication when prompted.

```sh
npm ci
npm login && npm publish --access public
```

In the [package access settings](https://www.npmjs.com/package/tg-yolo-cli/access), add a [Trusted Publisher](https://docs.npmjs.com/trusted-publishers/) for GitHub Actions. Use owner `d0kur0`, repository `tg-yolo-cli`, workflow `ci.yml`, and allow `npm publish`. Then set the GitHub repository variable `NPM_TRUSTED_PUBLISHER` to `true` to enable the release job. Later releases use OIDC and include provenance.

## Publish an existing tag

For manual publication of an unpublished version, also authorize `publish.yml` as a Trusted Publisher with permission to publish. The workflow verifies, builds, and publishes the selected GitHub Release tag. An omitted `ref` selects the latest release.

```sh
gh workflow run publish.yml --repo d0kur0/tg-yolo-cli -f ref=v1.2.3
```

## Optional app-owned Telegram credentials

Set `TG_APP_API_ID` and `TG_APP_API_HASH` as a pair in the release build environment or GitHub Actions secrets. Use credentials that the app owner has authorized for distribution. A published bundle exposes these values to anyone who can download it. Omit both to use terminal provisioning on first login. User-provided credentials take precedence over the bundled pair.
