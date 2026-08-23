# Contributing

Thanks for your interest in improving electron-builder-github-release.

## Development setup

```bash
npm ci
cp .env.example .env   # point REPO_OWNER / REPO_NAME at any public repo
npm run dev            # runs src/index.ts with reload via nodemon
```

## Before opening a PR

```bash
npm run typecheck
npm test
npm run build
```

CI runs all three on every PR, plus a Docker build.

## Guidelines

- **Keep it dependency-light.** This is meant to be a small, auditable service; please
  justify any new runtime dependency.
- **Do not weaken the publish gate.** `src/verify.ts` and `syncChannel` in
  `src/updater.ts` exist because `electron-builder` uploads artifacts after creating the
  release: a release becomes visible only once every artifact its metadata advertises is
  present with a matching size and SHA-512, and the swap is an atomic rename plus a
  pointer flip. If you change that path, explain how a client still cannot observe a
  half-published release. `test/integration.test.ts` covers this end to end.
- **Range handling is load-bearing.** `electron-updater`'s differential downloader needs
  correct `multipart/byteranges` responses. `test/fileServer.test.ts` pins the behaviour.
- **Treat request paths as hostile.** Express percent-decodes `req.params`, so anything
  joined onto a cache directory goes through `isSafeFilename` first.
- **New configuration** goes through `src/config.ts` with a sensible default, plus a
  matching entry in `.env.example` and the README table.
- Add a `CHANGELOG.md` entry for anything user-visible.

## Reporting bugs

Open an issue with what you expected, what happened, your channel/tag setup, the output
of `GET /status`, and relevant server logs. For update-download problems, include the
client-side `electron-updater` log if you can.

## Security

Please report vulnerabilities privately — see [SECURITY.md](SECURITY.md).
