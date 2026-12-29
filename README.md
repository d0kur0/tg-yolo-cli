# tg-yolo-cli

[![CI](https://github.com/d0kur0/tg-yolo-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/d0kur0/tg-yolo-cli/actions/workflows/ci.yml)
[![GitHub Release](https://img.shields.io/github/v/release/d0kur0/tg-yolo-cli)](https://github.com/d0kur0/tg-yolo-cli/releases/latest)
[![npm](https://img.shields.io/npm/v/tg-yolo-cli)](https://www.npmjs.com/package/tg-yolo-cli)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-green)](https://nodejs.org)

A TypeScript CLI for personal Telegram accounts over MTProto. Browse chats, read threads, manage messages and media, and invoke raw Telegram methods with YOLO mode. The npm artifact bundles GramJS and its JavaScript runtime dependencies.

[Changelog](CHANGELOG.md) · [Release process](docs/RELEASING.md)

## Install and sign in

```sh
npm install -g tg-yolo-cli
tg --help
```

Both `tg` and `tg-yolo` open the same CLI. A build with app-owned API credentials can sign in directly. If neither the build nor your profile has credentials, the first `tg login` prompts for one-time setup and then continues sign-in.

```sh
tg login
tg status --json
```

`tg login` opens QR login by default. Scan from **Settings → Devices → Link Desktop Device** in Telegram. The CLI refreshes the QR as needed and prompts for your cloud password if 2FA is enabled. Password input is hidden, the hint is shown when Telegram supplies one, and you have up to three attempts.

For phone login, run `tg login +79991234567`, `tg login --phone +79991234567`, or `tg login --use-phone` to enter the number interactively. The login code is visible while you type. Prompts and QR codes go to stderr.

`tg auth setup --auto` prompts for your international phone number and the one-time code sent by `my.telegram.org`. It retrieves the API credentials or creates an app in your account and saves the credentials to your OS credential store. If the [Telegram web form](https://my.telegram.org/apps) declines automated setup, obtain your API ID and hash under **API development tools**. Enter them with `tg auth setup`, pass `--api-id <id> --api-hash <hash>`, or use the `TG_API_ID` and `TG_API_HASH` environment variables.

To sign in from a script, call both commands under the same profile.

```sh
tg auth-code +15550100123 --json
tg auth-confirm +15550100123 "$LOGIN_CODE" --json
printf '%s\n' "$TG_2FA_PASSWORD" | tg auth-confirm +15550100123 "$LOGIN_CODE" --password-stdin --json
```

Run the third line if Telegram requires 2FA. A pending session expires locally after ten minutes, and Telegram may expire its login code earlier. `tg logout` clears the local session. `tg logout --revoke` also revokes a stored session with Telegram.

## Access policy

Each profile starts in strict allowlist mode. `chats --discover` returns discovery metadata without message content.

| Level | Permissions |
| --- | --- |
| `none` | Discover chat IDs, names and types |
| `read` | Read chat metadata, members, messages, topics, search results and downloads |
| `write` | Read, send, edit own messages, forward, react, upload and mark as read |
| `admin` | Write, delete, pin, unpin and edit channel posts |

With `access default read`, unlisted chats get read access. Explicit denies override grants. Disabled actions override per-chat permissions. Forwarding requires read access on the source and write access on the destination. Uploads and downloads default to 50 MiB each. Downloads need a known media size and never replace an existing file.

```sh
tg chats --discover --json
tg access allow @mygroup --resolve --level read
tg history @mygroup --limit 10 --json
tg access deny @privategroup
tg access action disable upload
tg access limits --max-download-mb 25
```

Use the marked chat ID from discovery, including the leading minus sign for groups and channels. Resolved grants are bound to an immutable peer ID. An offline grant to `@username` follows that username if it changes owners.

## YOLO mode

Enable YOLO for one command with `--yolo`, in the process environment with `TG_YOLO=1` or `true`, or persistently for a profile with `tg access yolo on`. Precedence is flag, environment, then config. `tg access show` reports the active source. YOLO skips the local policy and media limits. Telegram still applies account permissions and server limits.

```sh
tg raw help.GetConfig --yolo --json
tg raw messages.GetHistory --yolo --params-file request.json --dry-run --json
tg access yolo off
```

Raw methods correspond to the [GramJS TL API](https://gram.js.org/tl/). Use camelCase field names. For nested TL constructors use `{"$type":"InputPeerSelf"}`. Use `{"$long":"1234567890123456789"}` for long integers and `{"$bytes":"AQID"}` for base64 bytes. `raw --dry-run` resolves the request class and parses the supplied JSON locally.

## Command reference

Every command supports `--help`. Global options are `--json`, `--verbose`, `--profile <name>`, `--config <path>` and `--yolo`. Mutating Telegram content commands support `--dry-run`. Plans can resolve peers and read message metadata to check authorization.

| Command | Options and arguments |
| --- | --- |
| `auth setup` | `--auto` or `--api-id` and `--api-hash` |
| `login [phone]` | `--qr` (default), `--phone <phone>`, `--use-phone`, `--api-id`, `--api-hash` |
| `auth-code <phone>` | `--api-id`, `--api-hash` |
| `auth-confirm <phone> <code>` | `--password-stdin` or `--password` |
| `logout` | `--revoke`, `--dry-run` |
| `status` | `--offline` |
| `access show` | Alias `access status` |
| `access yolo <on\|off\|status>` | Manage persistent YOLO |
| `access default <none\|read>` | Set the baseline |
| `access allow <chat>` | `--level`, `--label`, `--resolve` |
| `access deny <chat>` | `--label`, `--resolve` |
| `access revoke <chat>` | Remove a grant or deny |
| `access action <enable\|disable> <action>` | Toggle an action |
| `access limits` | `--max-download-mb`, `--max-upload-mb` |
| `access reset` | `--yes` |
| `chats` | `--query`, `--type`, `--limit`, `--archived`, `--discover` |
| `chat-info <chat>` | Chat metadata |
| `members <chat>` | `--query`, `--limit` |
| `user <user>` | Alias `sender` |
| `history <chat>` | `--limit`, `--from`, `--min-id`, `--offset-date`. Alias `read-chat` |
| `topics <chat>` | `--query`, `--limit`. Aliases `discussions`, `threads` |
| `thread <chat> <id>` | `--from`, `--limit`. Alias `read-thread` |
| `message <chat> <ids...>` | Read selected messages |
| `pinned <chat>` | `--limit` |
| `search <query>` | `--chat`, `--from-user`, `--limit` |
| `send <chat> [text]` | `--stdin`, `--text-file`, `--reply-to`, `--topic`, `--parse-mode`, `--silent`, `--no-webpage`, `--schedule` |
| `edit <chat> <id> [text]` | `--stdin`, `--text-file`, `--parse-mode`, `--no-webpage` |
| `delete <chat> <ids...>` | `--revoke` |
| `forward <from> <to> <ids...>` | `--topic`, `--drop-author`, `--silent` |
| `react <chat> <id> [emoji]` | `--clear`, `--big` |
| `pin <chat> <id>` | `--notify`, `--pm-oneside` |
| `unpin <chat> [id]` | `--all` |
| `upload <chat> <path>` | `--caption`, `--reply-to`, `--topic`, `--voice`, `--video-note`, `--force-document`, `--silent` |
| `download <chat> <id>` | `--out` |
| `mark-read <chat>` | `--max-id` |
| `raw <method>` | `--params` or `--params-file`, requires YOLO |

## Scripting and local storage

```sh
tg --profile agent chats --discover --json | jq -r '.[].chat_id'
tg --profile agent send @mygroup "Build completed" --dry-run --json
```

Successful JSON results go to stdout and errors go to stderr with a nonzero exit code. Telegram long IDs are strings. For headless use, set `TG_API_ID`, `TG_API_HASH` and `TG_SESSION` through your secret manager. Environment overrides are ephemeral. Choose a separate profile with `--profile`.

Policy defaults to `%APPDATA%/tg-yolo-cli/config.json` on Windows and `${XDG_CONFIG_HOME:-$HOME/.config}/tg-yolo-cli/config.json` elsewhere. `--config` overrides `TG_CLI_CONFIG` and the default path. API hashes and sessions live in Windows Credential Manager, macOS Keychain, or Linux Secret Service via `secret-tool`. Linux falls back to a user-owned `credentials.json` in the same default config directory with mode `0600` when Secret Service is unavailable. Keep that file and its backups private.
