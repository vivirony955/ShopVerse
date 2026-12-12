#!/usr/bin/env bash
# Run on the server (as ubuntu) after the code is copied to /opt/shopverse/app.
# Creates .env with generated secrets on first run (never overwrites),
# installs the backup cron, and starts the stack.
set -euo pipefail

APP=/opt/shopverse/app
cd "$APP"

if [ ! -f .env ]; then
  gen() { openssl rand -base64 48 | tr -d '\n/+=' | cut -c1-48; }
  cat > .env <<EOF
# Generated on $(date -Is). Lives only on the server — never commit.
SITE_DOMAIN=elxinest.com
NODE_ENV=production

POSTGRES_DB=shopverse
POSTGRES_USER=postgres
POSTGRES_PASSWORD=$(gen)

JWT_SECRET=$(gen)
JWT_REFRESH_SECRET=$(gen)
NEXTAUTH_SECRET=$(gen)
NEXTAUTH_URL=https://elxinest.com
CORS_ORIGIN=https://elxinest.com

# TODO(owner): replace with your real Stripe keys, then:
#   docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml up -d backend
STRIPE_SECRET_KEY=sk_test_REPLACE_ME
STRIPE_WEBHOOK_SECRET=whsec_REPLACE_ME

# TODO(owner): set SMTP_PASS (and host/user if not Resend) to enable emails.
SMTP_HOST=smtp.resend.com
SMTP_PORT=465
SMTP_USER=resend
SMTP_PASS=REPLACE_ME
SMTP_FROM=noreply@elxinest.com
EOF
  chmod 600 .env
  echo "Created $APP/.env with generated secrets."
fi

chmod +x deploy/backup.sh
( { crontab -l 2>/dev/null || true; } | { grep -v 'deploy/backup.sh' || true; } ; \
  echo "30 2 * * * $APP/deploy/backup.sh >> /opt/shopverse/backups/backup.log 2>&1" ) | crontab -
mkdir -p /opt/shopverse/backups

docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml --env-file .env up -d
docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml ps
