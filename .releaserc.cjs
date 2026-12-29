module.exports = {
  branches: ['main'],
  tagFormat: 'v${version}',
  repositoryUrl: 'https://github.com/d0kur0/tg-yolo-cli.git',
  plugins: [
    ['@semantic-release/commit-analyzer', {preset: 'conventionalcommits'}],
    ['@semantic-release/release-notes-generator', {preset: 'conventionalcommits'}],
    ['@semantic-release/changelog', {changelogFile: 'CHANGELOG.md'}],
    ['@semantic-release/npm', {
      npmPublish: Boolean(process.env.NPM_TOKEN?.trim() || process.env.NPM_TRUSTED_PUBLISHER === 'true'),
      tarballDir: 'release-dist',
    }],
    ['@semantic-release/exec', {prepareCmd: 'node scripts/release-checksum.ts ${nextRelease.version}'}],
    ['@semantic-release/git', {
      assets: ['CHANGELOG.md', 'package.json', 'package-lock.json'],
      message: 'chore(release): ${nextRelease.version} [skip ci]\n\n${nextRelease.notes}',
    }],
    ['@semantic-release/github', {
      successComment: false,
      failComment: false,
      failTitle: false,
      assets: [
        {path: 'release-dist/*.tgz', label: 'npm package tarball'},
        {path: 'release-dist/SHA256SUMS', label: 'SHA256 checksums'},
      ],
    }],
  ],
};
