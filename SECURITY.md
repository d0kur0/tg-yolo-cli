# Security

Report vulnerabilities privately through GitHub's **Report a vulnerability** option on the repository Security tab, if available. Contact the maintainer privately if the option is unavailable. Use synthetic fixtures and omit session strings, login codes, QR tokens, API hashes, phone numbers and private message content.

The access policy governs operations through this CLI. A process that can read or change the same account credentials or configuration can use the Telegram session independently. Give agents a dedicated OS account and Telegram profile when you need isolation. Grant access by canonical peer ID when configuring long-lived permissions.

If a session leaks, terminate it in Telegram under **Settings → Devices**. Treat fallback credential files and any copies or backups as secrets.
