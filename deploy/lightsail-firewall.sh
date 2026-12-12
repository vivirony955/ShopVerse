#!/usr/bin/env bash
# Lightsail (cloud) firewall for elxinest-shop. Run from your PC (needs AWS CLI login).
#
#   bash deploy/lightsail-firewall.sh            # SSH only from THIS PC's current IP
#   bash deploy/lightsail-firewall.sh 1.2.3.4    # SSH only from a given IP
#
# Your home IP can change. If SSH stops connecting, just re-run this script.
# Lightsail's in-browser SSH keeps working either way (lightsail-connect alias).
set -euo pipefail

INSTANCE=elxinest-shop
MYIP=${1:-$(curl -s https://checkip.amazonaws.com | tr -d '[:space:]')}
[[ $MYIP =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "could not detect IP: '$MYIP'"; exit 1; }

aws lightsail put-instance-public-ports --instance-name "$INSTANCE" --port-infos \
  "fromPort=80,toPort=80,protocol=tcp,cidrs=0.0.0.0/0,ipv6Cidrs=::/0" \
  "fromPort=443,toPort=443,protocol=tcp,cidrs=0.0.0.0/0,ipv6Cidrs=::/0" \
  "fromPort=443,toPort=443,protocol=udp,cidrs=0.0.0.0/0,ipv6Cidrs=::/0" \
  "fromPort=22,toPort=22,protocol=tcp,cidrs=$MYIP/32,cidrListAliases=lightsail-connect" \
  --query "operation.status" --output text

aws lightsail get-instance-port-states --instance-name "$INSTANCE" \
  --query "portStates[].[fromPort,protocol,join(',',cidrs),join(',',ipv6Cidrs),join(',',cidrListAliases)]" --output table
