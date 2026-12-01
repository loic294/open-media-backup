# Open Media Backup update proxy

Cloudflare Worker that hides GitHub release URLs from Tauri clients and serves the dynamic updater response expected by `tauri-plugin-updater`.

The app uses `https://update-open-media-backup.loicba.me/:target/:arch/:current_version`. After deploying, configure that custom domain with HTTPS in Cloudflare so both routes below reach this Worker; deployment alone does not configure the custom domain.

## Routes

- `GET /:target/:arch/:current_version` reads `latest.json` from the latest published `loic294/open-media-backup` GitHub release through the public release-download route. It returns `204` when the latest release is not newer or has no `${target}-${arch}` platform, otherwise it returns `{ version, notes, pub_date, url, signature }`.
- `GET /download/:assetName` streams the matching release asset through the Worker.

The release manifest is cached in the Worker Cache API for about five minutes. Checks and installer downloads do not use the GitHub REST API, so they do not depend on its shared-IP rate limit or require a GitHub token. Notes and publication dates come from the release manifest.

## Development

```sh
npm install
npx vitest run
npx wrangler dev
```

Deploy with:

```sh
npx wrangler deploy
```
