# Security Policy

## Supported versions

The latest released version is supported. Fixes are not backported.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's
[private vulnerability reporting](https://github.com/Artiesy/electron-builder-github-release/security/advisories/new)
instead. You should get an acknowledgement within a few days.

Useful things to include: affected version, configuration (channels, whether a token or
webhook secret is set), reproduction steps, and impact.

## Deployment notes

This service sits in the auto-update path of a desktop application, so a few
deployment choices matter:

- **Serve it over HTTPS.** `electron-updater` requires an HTTPS feed in production.
  Terminate TLS in a reverse proxy in front of the server.
- **`REFRESH_TOKEN` and `GITHUB_WEBHOOK_SECRET` are credentials.** Both endpoints return
  `404` when unset, and both are compared in constant time. Rotate them like any secret.
- **`GITHUB_TOKEN` only needs read access** to the mirrored repository's contents. A
  fine-grained token with `Contents: read` is enough; do not grant write scopes.
- **The cache directory is served.** Everything under `RELEASES_DIR` that isn't a
  dotfile is reachable at `/:channel/:file` for its channel. Don't put anything else
  there.
- Artifact integrity is verified against the SHA-512 recorded in the release's own
  `latest*.yml`. That protects against a corrupted or truncated transfer — it is not a
  substitute for **code signing** your application, which is what protects users against
  a compromised release.
