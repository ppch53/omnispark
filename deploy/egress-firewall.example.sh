#!/bin/sh
# Host-level egress isolation for the OmniSpark deployment (defense-in-depth
# on top of the in-process SSRF protections). NOT executed automatically —
# review before use. Must be run as root. Idempotent: re-running flushes and
# repopulates the dedicated chains.
#
# Matches packets arriving on the os-edge0 bridge interface (the deterministic
# bridge of the omnispark_edge docker network) — no subnet variables needed.
#
# Two paths are covered because Docker treats them differently:
#   - FORWARD (container -> anywhere off-host): hits the DOCKER-USER chain.
#   - INPUT  (container -> the host itself: bridge gateway, host public IPs,
#     published ports): never traverses FORWARD, so it needs its own chain.
# The server -> searxng traffic uses the separate `internal` network and is
# unaffected by these rules.
#
# DNS: Docker's embedded resolver (127.0.0.11) forwards to the host's
# non-loopback upstream nameservers FROM THE CONTAINER'S network namespace, so
# those packets traverse os-edge0 and would hit the DROP list below (cloud
# resolvers live in dropped ranges: AWS 10.x/169.254.169.253, GCP
# 169.254.169.254, Alibaba 100.100.2.136/138). We therefore explicitly allow
# UDP+TCP/53 to the host's configured resolvers BEFORE the drops. Resolvers are
# auto-detected (systemd-resolved's upstream list when present, else
# /etc/resolv.conf; loopback entries are skipped because Docker forwards those
# from the host namespace). Override with:
#   OMNISPARK_DNS_SERVERS="1.1.1.1 9.9.9.9" ./egress-firewall.example.sh
#
# Persistence across reboots (iptables-persistent, a systemd unit, ...) is the
# operator's job — these rules vanish on reboot otherwise.
set -eu

IFACE="os-edge0"

if [ "$(id -u)" != "0" ]; then
  echo "must run as root" >&2
  exit 1
fi

if [ -n "${OMNISPARK_DNS_SERVERS:-}" ]; then
  DNS_SERVERS="$OMNISPARK_DNS_SERVERS"
else
  RESOLV_CONF="/etc/resolv.conf"
  if [ -r /run/systemd/resolve/resolv.conf ]; then
    RESOLV_CONF="/run/systemd/resolve/resolv.conf"
  fi
  # skip loopback servers — Docker forwards those from the host namespace
  DNS_SERVERS=$(awk '/^nameserver/ { print $2 }' "$RESOLV_CONF" | grep -v -e '^127\.' -e '^::1$' || true)
fi
DNS_V4=""
DNS_V6=""
for ns in $DNS_SERVERS; do
  case "$ns" in
    *:*) DNS_V6="$DNS_V6 $ns" ;;
    *)   DNS_V4="$DNS_V4 $ns" ;;
  esac
done

# --- IPv4 ---------------------------------------------------------------
iptables -N OMNISPARK-EGRESS 2>/dev/null || true
iptables -F OMNISPARK-EGRESS
iptables -A OMNISPARK-EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
for ns in $DNS_V4; do
  iptables -A OMNISPARK-EGRESS -d "$ns" -p udp --dport 53 -j RETURN
  iptables -A OMNISPARK-EGRESS -d "$ns" -p tcp --dport 53 -j RETURN
done
for net in \
  0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 \
  172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.168.0.0/16 198.18.0.0/15 \
  198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4
do
  iptables -A OMNISPARK-EGRESS -d "$net" -j DROP
done
iptables -A OMNISPARK-EGRESS -j RETURN
iptables -C DOCKER-USER -i "$IFACE" -j OMNISPARK-EGRESS 2>/dev/null || iptables -I DOCKER-USER 1 -i "$IFACE" -j OMNISPARK-EGRESS

iptables -N OMNISPARK-HOST 2>/dev/null || true
iptables -F OMNISPARK-HOST
iptables -A OMNISPARK-HOST -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
for ns in $DNS_V4; do
  iptables -A OMNISPARK-HOST -d "$ns" -p udp --dport 53 -j ACCEPT
  iptables -A OMNISPARK-HOST -d "$ns" -p tcp --dport 53 -j ACCEPT
done
iptables -A OMNISPARK-HOST -j DROP
iptables -C INPUT -i "$IFACE" -j OMNISPARK-HOST 2>/dev/null || iptables -I INPUT 1 -i "$IFACE" -j OMNISPARK-HOST

# --- IPv6 (only if the docker host has an ip6tables DOCKER-USER chain) --
if ip6tables -L DOCKER-USER >/dev/null 2>&1; then
  ip6tables -N OMNISPARK-EGRESS6 2>/dev/null || true
  ip6tables -F OMNISPARK-EGRESS6
  ip6tables -A OMNISPARK-EGRESS6 -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  for ns in $DNS_V6; do
    ip6tables -A OMNISPARK-EGRESS6 -d "$ns" -p udp --dport 53 -j RETURN
    ip6tables -A OMNISPARK-EGRESS6 -d "$ns" -p tcp --dport 53 -j RETURN
  done
  for net in \
    ::/128 ::1/128 ::ffff:0:0/96 64:ff9b::/96 100::/64 2001:db8::/32 \
    fc00::/7 fe80::/10 ff00::/8
  do
    ip6tables -A OMNISPARK-EGRESS6 -d "$net" -j DROP
  done
  ip6tables -A OMNISPARK-EGRESS6 -j RETURN
  ip6tables -C DOCKER-USER -i "$IFACE" -j OMNISPARK-EGRESS6 2>/dev/null || ip6tables -I DOCKER-USER 1 -i "$IFACE" -j OMNISPARK-EGRESS6

  ip6tables -N OMNISPARK-HOST6 2>/dev/null || true
  ip6tables -F OMNISPARK-HOST6
  ip6tables -A OMNISPARK-HOST6 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  for ns in $DNS_V6; do
    ip6tables -A OMNISPARK-HOST6 -d "$ns" -p udp --dport 53 -j ACCEPT
    ip6tables -A OMNISPARK-HOST6 -d "$ns" -p tcp --dport 53 -j ACCEPT
  done
  ip6tables -A OMNISPARK-HOST6 -j DROP
  ip6tables -C INPUT -i "$IFACE" -j OMNISPARK-HOST6 2>/dev/null || ip6tables -I INPUT 1 -i "$IFACE" -j OMNISPARK-HOST6
fi

echo "egress rules installed for interface $IFACE"
echo "allowed DNS resolvers:${DNS_SERVERS:+ $DNS_SERVERS}"
