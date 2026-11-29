#!/bin/sh
# Example host-level egress isolation for the OmniSpark server container
# (defense-in-depth on top of the in-process SSRF protections).
# NOT executed automatically — review and adapt subnet/interface first.
#
# Find the edge network subnet:
#   docker network inspect deploy_edge --format '{{(index .IPAM.Config 0).Subnet}}'
EDGE_SUBNET="172.20.0.0/16"   # <-- replace with the actual edge subnet

# Drop traffic from the server edge subnet to cloud metadata endpoints,
# RFC1918/CGNAT ranges and the host itself, in the DOCKER-USER chain
# (evaluated before Docker's own forwarding rules).
iptables -I DOCKER-USER -s "$EDGE_SUBNET" -d 169.254.169.254 -j DROP
iptables -I DOCKER-USER -s "$EDGE_SUBNET" -d 10.0.0.0/8 -j DROP
iptables -I DOCKER-USER -s "$EDGE_SUBNET" -d 172.16.0.0/12 -j DROP
iptables -I DOCKER-USER -s "$EDGE_SUBNET" -d 192.168.0.0/16 -j DROP
iptables -I DOCKER-USER -s "$EDGE_SUBNET" -d 100.64.0.0/10 -j DROP
iptables -I DOCKER-USER -s "$EDGE_SUBNET" -d 127.0.0.0/8 -j DROP
# IPv6: link-local, ULA, metadata
ip6tables -I DOCKER-USER -s "$EDGE_SUBNET" -d fe80::/10 -j DROP 2>/dev/null || true
ip6tables -I DOCKER-USER -s "$EDGE_SUBNET" -d fc00::/7 -j DROP 2>/dev/null || true
