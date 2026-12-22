# SAK Mail on the Sir Apollo VM

Production runs on the Sir Apollo VM (`srapollovm`, reached over the WireGuard VPN with `ssh sak`),
as the Docker project `sak-mail` in `/srv/projects/sak-mail` (a clone of this repo).

| Container | What it does | Reachable at |
|---|---|---|
| `db` | PostgreSQL 18 (as on Railway), volume `sak-mail_pgdata` | inside the project network only |
| `app` | Next.js app; runs `prisma migrate deploy` and the seed on start | `127.0.0.1:4300`, for the Cloudflare tunnel |

The public address `email.sirapollokaggwaschools.co.ug` is a route on the Cloudflare tunnel
`sak-website` (service `cloudflared-sak-website` on the server) to `http://127.0.0.1:4300`.
The email worker in the same Cloudflare account posts incoming mail to
`https://email.sirapollokaggwaschools.co.ug/api/inbound`.

## Updates

Pushing to `main` is all it takes. `sak-mail-deploy.timer` checks GitHub every 2 minutes and runs
`deploy/vm/deploy.sh`, which backs up the database, builds the new image while the old container
keeps serving, swaps it and waits for the health check (`/api/health`). If the check fails, it puts
the previous image back. A commit that failed is not retried; the next push is.

```
ssh sak 'journalctl -u sak-mail-deploy -n 50 --no-pager'                     # last deploys
ssh sak '/srv/projects/sak-mail/deploy/vm/deploy.sh --force'                  # rebuild now
ssh sak 'cd /srv/projects/sak-mail && docker compose -p sak-mail -f deploy/vm/compose.yml --env-file .env.vm ps'
```

## Backups

`sak-mail-backup.timer` dumps the database every night at 03:00, and every deploy dumps it first.
Files: `/srv/projects/backups/sak-mail/sakmail-*.dump`, newest 14 kept. Restore instructions are at
the top of `backup.sh`.

## Settings

`/srv/projects/sak-mail/.env.vm` (never committed) holds `POSTGRES_PASSWORD` and the app's variables
(`SESSION_SECRET`, `BREVO_API_KEY`, `CLOUDINARY_*`, `PUBLIC_URL`, ...). The inbound webhook secret is
stored in the database (Setup screen). After editing `.env.vm`, run `deploy.sh --force` so the
container picks it up.

## One-time server setup

`server-setup.sh` (owner, sudo) creates the folders and installs the systemd units in `systemd/`.
The timers do nothing until `/srv/projects/sak-mail/.deploy/enabled` exists.

## Moving off Railway

`sync-from-railway.sh`, run from the laptop with the Railway CLI logged in, copies the Railway
database over the server's (backing the server up first and checking every table's row count). Run
it right before the DNS switch. Once `email.sirapollokaggwaschools.co.ug` is no longer answered by
Railway it refuses to run, so it can never overwrite the live mail with Railway's stale copy.
