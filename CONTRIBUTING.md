# Contributing

Use Node.js 20.19 or later for development. Run `npm ci`, `npm run typecheck`, `npm test`, and `npm pack --dry-run` before opening a pull request.

Keep Telegram calls behind the policy guard and use mock clients for tests. Cover permission checks against canonical IDs as well as usernames. Use separate disposable accounts and chats if you test against Telegram. Never commit account credentials, sessions, transcripts or downloaded media.
