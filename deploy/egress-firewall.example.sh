#!/bin/sh
# Host-level egress isolation for the OmniSpark deployment (defense-in-depth
# on top of the in-process SSRF protections). NOT executed automatically —
# review before use. Must be run as root. Idempotent: dedicated chains are
# flushed and repopulated; jump rules are inserted at position 1 only when
# absent (DOCKER-USER/INPUT are never flushed and no other chain is touched).
#
# Matches packets arriving on the deterministic bridge interfaces of the three
# docker networks — no subnet variables needed:
#   - os-edge0 (omnispark_edge): server egress — upstream LLM APIs + host port.
#   - os-sx0   (omnispark_searxng_egress): searxng egress to search engines.
#   - os-int0  (omnispark_internal): server <-> searxng only; must never
#     forward off-bridge (defense-in-depth on top of Docker's own internal
#     isolation; intra-bridge traffic keeps working even with br_netfilter on).
#
# Two paths are covered because Docker treats them differently:
#   - FORWARD (container -> anywhere off-host): hits the DOCKER-USER chain.
#   - INPUT  (container -> the host itself: bridge gateway, host public IPs,
#     published ports): never traverses FORWARD, so it needs its own chain.
#
# DNS: Docker's embedded resolver (127.0.0.11) forwards to the host's
# non-loopback upstream nameservers FROM THE CONTAINER'S network namespace, so
# those packets traverse the egress bridges and would hit the DROP list below
# (cloud resolvers live in dropped ranges: AWS 10.x/169.254.169.253, GCP
# 169.254.169.254, Alibaba 100.100.2.136/138). We therefore explicitly allow
# UDP+TCP/53 to the host's configured resolvers BEFORE the drops. Resolvers are
# auto-detected (systemd-resolved's upstream list when present, else
# /etc/resolv.conf; loopback entries are skipped because Docker forwards those
# from the host namespace). Override with:
#   OMNISPARK_DNS_SERVERS="1.1.1.1 9.9.9.9" ./egress-firewall.example.sh
#
# Persistence: these rules vanish on reboot. The script needs the DOCKER-USER
# chain to exist, so it must run after dockerd; "-i" matches by interface
# name, so the bridges need not exist yet. Example systemd oneshot:
#   [Unit]
#   Description=OmniSpark egress firewall
#   After=docker.service
#   Requires=docker.service
#   [Service]
#   Type=oneshot
#   ExecStart=/bin/sh /path/to/egress-firewall.example.sh
#   RemainAfterExit=yes
#   [Install]
#   WantedBy=multi-user.target
set -eu

EGRESS_IFACES="os-edge0 os-sx0"
HOST_IFACES="os-edge0 os-sx0 os-int0"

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

iptables -N OMNISPARK-HOST 2>/dev/null || true
iptables -F OMNISPARK-HOST
iptables -A OMNISPARK-HOST -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
for ns in $DNS_V4; do
  iptables -A OMNISPARK-HOST -d "$ns" -p udp --dport 53 -j ACCEPT
  iptables -A OMNISPARK-HOST -d "$ns" -p tcp --dport 53 -j ACCEPT
done
iptables -A OMNISPARK-HOST -j DROP

for iface in $EGRESS_IFACES; do
  iptables -C DOCKER-USER -i "$iface" -j OMNISPARK-EGRESS 2>/dev/null || iptables -I DOCKER-USER 1 -i "$iface" -j OMNISPARK-EGRESS
done
for iface in $HOST_IFACES; do
  iptables -C INPUT -i "$iface" -j OMNISPARK-HOST 2>/dev/null || iptables -I INPUT 1 -i "$iface" -j OMNISPARK-HOST
done
# the internal bridge must never forward off-bridge
iptables -C DOCKER-USER -i os-int0 ! -o os-int0 -j DROP 2>/dev/null || iptables -I DOCKER-USER 1 -i os-int0 ! -o os-int0 -j DROP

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

  ip6tables -N OMNISPARK-HOST6 2>/dev/null || true
  ip6tables -F OMNISPARK-HOST6
  ip6tables -A OMNISPARK-HOST6 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  for ns in $DNS_V6; do
    ip6tables -A OMNISPARK-HOST6 -d "$ns" -p udp --dport 53 -j ACCEPT
    ip6tables -A OMNISPARK-HOST6 -d "$ns" -p tcp --dport 53 -j ACCEPT
  done
  ip6tables -A OMNISPARK-HOST6 -j DROP

  for iface in $EGRESS_IFACES; do
    ip6tables -C DOCKER-USER -i "$iface" -j OMNISPARK-EGRESS6 2>/dev/null || ip6tables -I DOCKER-USER 1 -i "$iface" -j OMNISPARK-EGRESS6
  done
  for iface in $HOST_IFACES; do
    ip6tables -C INPUT -i "$iface" -j OMNISPARK-HOST6 2>/dev/null || ip6tables -I INPUT 1 -i "$iface" -j OMNISPARK-HOST6
  done
  ip6tables -C DOCKER-USER -i os-int0 ! -o os-int0 -j DROP 2>/dev/null || ip6tables -I DOCKER-USER 1 -i os-int0 ! -o os-int0 -j DROP
fi

echo "egress rules installed for interfaces os-edge0 os-sx0 os-int0"
echo "allowed DNS resolvers:${DNS_SERVERS:+ $DNS_SERVERS}"
