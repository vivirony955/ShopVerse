# Single-server deploy — AWS Lightsail (2 GB)

| Item | Value |
|---|---|
| Instance | `elxinest-shop` — Lightsail `small_3_1` (2 vCPU, 2 GB RAM, 60 GB SSD), `ap-south-1a`, Ubuntu 24.04 |
| Static IP | `elxinest-ip` → `43.204.249.159` |
| Open ports | 22, 80, 443 (tcp+udp) |
| SSH | `ssh -i ~/.ssh/elxinest_lightsail ubuntu@43.204.249.159` |
| App dir | `/opt/shopverse/app` (`docker-compose.yml` + `deploy/` + `.env`) |
| Secrets | `/opt/shopverse/app/.env` on the server only (chmod 600) |
| Backups | nightly 02:30 `pg_dump` → `/opt/shopverse/backups` (7 days) |
| Swap | 2 GB `/swapfile`, swappiness 10 |

```
Internet → Caddy :80/:443 (auto HTTPS)
             ├── /api/*  → backend:3001  (NestJS + BullMQ workers)
             └── /*      → frontend:3000 (Next.js standalone)
           postgres:5432, redis:6379 — internal network only
```

## Memory budget (2 GB + 2 GB swap)

| Service | mem_limit |
|---|---|
| backend | 768 MB (heap 640) |
| frontend | 512 MB (heap 384) |
| postgres | 384 MB (shared_buffers 128 MB, max_connections 40) |
| redis | 160 MB (maxmemory 128 MB) |
| caddy | 64 MB |

Upgrade to the 4 GB plan (snapshot → new instance → move static IP) when memory
stays > 75% or before a sale.

## Deploy a new version

Images are built on a dev machine (never on the 2 GB server — `next build` would OOM).
`NEXT_PUBLIC_*` URLs are baked in at build time.

```bash
# on your PC, repo root
export NEXT_PUBLIC_API_URL=https://elxinest.com/api NEXT_PUBLIC_BACKEND_URL=https://elxinest.com/api
docker compose build backend frontend      # needs dummy values for the :? vars, see below
docker save shopverse/backend:latest shopverse/frontend:latest | gzip | \
  ssh -i ~/.ssh/elxinest_lightsail ubuntu@43.204.249.159 'gunzip | docker load'

# on the server
cd /opt/shopverse/app
docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml --env-file .env up -d
```

`docker compose build` validates the whole file, so export throwaway values for
`POSTGRES_PASSWORD JWT_SECRET JWT_REFRESH_SECRET STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET SMTP_PASS`
when building locally; they are not baked into the images.

The backend runs `prisma migrate deploy` on start (root `Dockerfile` CMD).

## Owner TODOs on the server

Edit `/opt/shopverse/app/.env` and replace the `REPLACE_ME` values:
- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` — payments do not work until set.
  Stripe webhook URL: `https://elxinest.com/api/payments/webhook`.
- `SMTP_PASS` (and host/user) — transactional email is disabled until set.

Then: `docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml --env-file .env up -d backend`

## Security hardening

Two scripts, both idempotent (safe to re-run):

| Script | Runs on | What it enforces |
|---|---|---|
| `deploy/server-harden.sh` | server, `sudo bash` | SSH key-only, no root, `AllowUsers ubuntu`, 3 tries · fail2ban (5 fails/10 min → 1 h ban) · ufw deny-by-default (22/80/443) · kernel network sysctls · Docker log rotation (10 MB × 3), `no-new-privileges`, `live-restore` · auto security updates + reboot 04:00 IST when needed |
| `deploy/lightsail-firewall.sh` | your PC (AWS CLI) | Cloud firewall: 80/443 open to all; **SSH 22 only from your current IP** + Lightsail browser SSH |

**SSH stops connecting?** Your home IP probably changed — run `bash deploy/lightsail-firewall.sh`
again, or use the Lightsail console's browser SSH (always allowed).

Not exposed to the internet: Postgres 5432, Redis 6379, backend 3001, frontend 3000
(verified closed from outside).

## Useful commands (on the server)

```bash
cd /opt/shopverse/app
C="docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml --env-file .env"
$C ps                      # status
$C logs -f --tail=100 backend
docker stats --no-stream   # memory per container
./deploy/backup.sh         # manual backup
# restore: gunzip -c backups/FILE.sql.gz | docker exec -i shopverse-postgres psql -U postgres -d shopverse
```
