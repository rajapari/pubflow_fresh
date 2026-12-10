# Staging environment

A complete second copy of PubFlow that runs the way the live site will: the
production images, production-mode login, and one address per service. It has
its own database, files, logins and mailbox, so nothing done in staging can
touch development, and both can run at once.

It runs on this machine today and moves to a server by changing one setting.

## Daily use

Docker Desktop must be running, with the development containers up (staging
borrows their converters).

| Command | What it does |
|---|---|
| `pnpm staging up` | Builds the current code and starts staging. Run it again to update. |
| `pnpm staging test` | Checks it: pages, sign-in, private files, converters. |
| `pnpm staging status` | What is running, and the addresses. |
| `pnpm staging logs api` | Follows one service's log. |
| `pnpm staging down` | Stops staging. Data is kept. |
| `pnpm staging reset --yes` | Stops staging and deletes all its data. |

- **Staging:** http://app.staging.localhost:8090
- **Email:** http://127.0.0.1:8026 shows every message staging sends
- **Accounts:** the demo logins (`editor@demo-journal.local`,
  `author@demo-journal.local`, `reviewer@demo-journal.local` and the rest, see
  [bots-architecture.md](bots-architecture.md)). They all share one password:
  `SEED_PASSWORD` in `.env.staging`.

`pnpm staging up` creates `.env.staging` the first time, with new random
secrets. It is never committed or copied into an image.

## Nothing reaches the outside world

| Service | In staging |
|---|---|
| Email | All of it stops at Mailpit. |
| Crossref | Test mode. |
| Copyleaks | Sandbox mode. |
| Stripe | Off until a test key is added. A live key is refused. |
| AI bots | Off until `ANTHROPIC_API_KEY_STAGING` is set. |
| PMC, Lulu, DOAJ, Portico, CLOCKSS | Not connected. |
| Search engines | Told not to index any page. |

To try one, put its test credentials in `.env.staging` and run
`pnpm staging up --no-build`.

## Light and full mode

**Light** (the default) borrows the development converters, which keep no
data, and leaves the document editor off. It fits in memory beside
development.

**Full** runs its own converters and the document editor. Docker is limited to
4 GB on this machine (`C:\Users\<you>\.wslconfig`), which is not enough for
full staging and development together. Either stop development first, or raise
`memory=4GB` and restart Docker.

To switch, set `COMPOSE_PROFILES=full` (or empty for light) in `.env.staging`,
then run `pnpm staging down` and `pnpm staging up`. Data is kept.

## Moving it to a server

Any Linux machine with Docker, Node 22 and pnpm works. Allow 8 GB of memory
and 60 GB of disk.

1. Point these five names at the server, replacing the domain with your own:
   `app.`, `api.`, `auth.`, `docs.` and `files.staging.example.com`.
2. Open port 443. Keep every other port except SSH closed.
3. Copy the code to the server, then:
   ```
   pnpm staging init --domain=staging.example.com
   pnpm staging up
   pnpm staging test
   ```

Certificates are issued automatically. Anyone who knows the address will see
the sign-in page, so treat `SEED_PASSWORD` as a real password. Read staging's
email over SSH: `ssh -L 8026:127.0.0.1:8026 <server>`.

An ARM server needs a check first: not every converter image has been built
for ARM.

## How it fits together

| File | Purpose |
|---|---|
| `infra/staging/docker-compose.yml` | The services and their settings |
| `infra/staging/Caddyfile` | The public addresses |
| `infra/staging/setup.mjs` | Migrations, login addresses and test accounts, on every `up` |
| `infra/staging/smoke.mjs` | The checks behind `pnpm staging test` |
| `scripts/staging.mjs` | The `pnpm staging` command |

`up` stops if a migration fails, before the apps are replaced.

The older `pnpm demo` ([staging-environment-setup.md](staging-environment-setup.md))
is different: it opens temporary public links to the *development* copy, for a
short demo.
