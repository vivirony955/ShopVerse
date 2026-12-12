#!/usr/bin/env bash
# OS-level hardening for the single Lightsail server. Idempotent — safe to re-run.
# Run on the server:  sudo bash /opt/shopverse/app/deploy/server-harden.sh
# The Lightsail (cloud) firewall is handled separately by deploy/lightsail-firewall.sh.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
export DEBIAN_FRONTEND=noninteractive

echo "== 1. SSH: key-only, no root, fewer tries"
# 00- prefix: sshd uses the FIRST value it sees, so this beats 50-cloud-init.conf.
cat > /etc/ssh/sshd_config.d/00-hardening.conf <<'EOF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AllowUsers ubuntu
MaxAuthTries 3
LoginGraceTime 30
X11Forwarding no
AllowAgentForwarding no
ClientAliveInterval 300
ClientAliveCountMax 2
EOF
sshd -t                      # abort (set -e) before reload if config is invalid
systemctl reload ssh

echo "== 2. fail2ban: ban IPs after repeated SSH failures"
apt-get install -y -qq fail2ban >/dev/null
cat > /etc/fail2ban/jail.d/sshd.local <<'EOF'
[sshd]
enabled  = true
backend  = systemd
maxretry = 5
findtime = 10m
bantime  = 1h
EOF
systemctl enable --now fail2ban
systemctl restart fail2ban

echo "== 3. ufw host firewall (second layer behind the Lightsail firewall)"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow 22/tcp  >/dev/null
ufw allow 80/tcp  >/dev/null
ufw allow 443/tcp >/dev/null
ufw allow 443/udp >/dev/null
ufw --force enable >/dev/null
# Note: Docker-published ports bypass ufw; only Caddy publishes (80/443), DB/Redis publish nothing.

echo "== 4. Kernel network hardening"
cat > /etc/sysctl.d/99-hardening.conf <<'EOF'
net.ipv4.tcp_syncookies = 1
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.default.rp_filter = 1
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv6.conf.all.accept_redirects = 0
net.ipv6.conf.default.accept_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv6.conf.all.accept_source_route = 0
net.ipv4.conf.all.log_martians = 1
net.ipv4.icmp_echo_ignore_broadcasts = 1
kernel.kptr_restrict = 2
kernel.dmesg_restrict = 1
fs.protected_hardlinks = 1
fs.protected_symlinks = 1
EOF
sysctl --system >/dev/null

echo "== 5. Docker: log rotation + no-new-privileges"
NEW_DAEMON='{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" },
  "no-new-privileges": true,
  "live-restore": true
}'
if [ "$(cat /etc/docker/daemon.json 2>/dev/null)" != "$NEW_DAEMON" ]; then
  echo "$NEW_DAEMON" > /etc/docker/daemon.json
  systemctl restart docker   # containers come back via restart: unless-stopped
  echo "   docker restarted; recreating containers so log limits apply"
  cd /opt/shopverse/app
  sudo -u ubuntu docker compose -f docker-compose.yml -f deploy/docker-compose.prod.yml --env-file .env up -d --force-recreate >/dev/null 2>&1
fi

echo "== 6. Automatic security updates, reboot at 04:00 IST if a kernel fix needs it"
apt-get install -y -qq unattended-upgrades >/dev/null
cat > /etc/apt/apt.conf.d/52-shopverse-reboot <<'EOF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "22:30";
EOF
timedatectl set-timezone UTC

echo "== 7. File permissions"
chmod 600 /opt/shopverse/app/.env
chmod 700 /opt/shopverse/backups 2>/dev/null || true

echo "done"
