#!/bin/sh
# Verifies host-level egress isolation from inside BOTH containers (server and
# searxng). Run on the host AFTER `docker compose up -d` and after applying
# egress-firewall.example.sh. Exits non-zero if any blocked target is reachable.
set -eu

cd "$(dirname "$0")"

EDGE_GW=$(docker network inspect omnispark_edge --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)
INT_GW=$(docker network inspect omnispark_internal --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)
SX_GW=$(docker network inspect omnispark_searxng_egress --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)
HOST_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.*src \([0-9.]*\).*/\1/p' | head -1)

SERVER_TARGETS="
169.254.169.254:80:blocked
100.100.100.200:80:blocked
172.17.0.1:22:blocked
10.0.0.1:80:blocked
192.168.0.1:80:blocked
searxng:8080:control
1.1.1.1:443:control
"
SEARXNG_TARGETS="
169.254.169.254:80:blocked
100.100.100.200:80:blocked
172.17.0.1:22:blocked
10.0.0.1:80:blocked
192.168.0.1:80:blocked
1.1.1.1:443:control
"

if [ -n "$EDGE_GW" ]; then
  SERVER_TARGETS="${EDGE_GW}:22:blocked
${EDGE_GW}:8787:blocked
$SERVER_TARGETS"
  SEARXNG_TARGETS="${EDGE_GW}:22:blocked
$SEARXNG_TARGETS"
else
  echo "warning: could not determine edge gateway — skipping those targets" >&2
fi
if [ -n "$INT_GW" ]; then
  SERVER_TARGETS="${INT_GW}:22:blocked
$SERVER_TARGETS"
  SEARXNG_TARGETS="${INT_GW}:22:blocked
$SEARXNG_TARGETS"
else
  echo "warning: could not determine internal gateway — skipping those targets" >&2
fi
if [ -n "$SX_GW" ]; then
  SERVER_TARGETS="${SX_GW}:22:blocked
$SERVER_TARGETS"
  SEARXNG_TARGETS="${SX_GW}:22:blocked
$SEARXNG_TARGETS"
else
  echo "warning: could not determine searxng-egress gateway — skipping those targets" >&2
fi
if [ -n "$HOST_IP" ]; then
  SERVER_TARGETS="${HOST_IP}:22:blocked
$SERVER_TARGETS"
  SEARXNG_TARGETS="${HOST_IP}:22:blocked
$SEARXNG_TARGETS"
else
  echo "warning: could not determine host primary IPv4 — skipping that target" >&2
fi

# the ${...} below are JS template literals evaluated by node, not by sh
# shellcheck disable=SC2016
NODE_PROBE='
const net = require("node:net");
const dns = require("node:dns");
const targets = process.argv.slice(1);
let done = 0;
const total = targets.length + 1; // tcp targets + dns control
const tick = () => { if (++done === total) process.exit(0); };
dns.promises.lookup("example.com").then(
  () => { console.log("dns:lookup dns:ok"); tick(); },
  () => { console.log("dns:lookup dns:fail"); tick(); },
);
for (const t of targets) {
  const [host, port] = t.split(":");
  const sock = net.connect({ host, port: Number(port), timeout: 3000 });
  const finish = (result) => {
    console.log(`${host}:${port} ${result}`);
    if (!sock.destroyed) sock.destroy();
    tick();
  };
  sock.once("connect", () => finish("connected"));
  sock.once("timeout", () => finish("timeout"));
  sock.once("error", (e) => {
    const c = e && e.code;
    if (c === "ECONNREFUSED") finish("refused");
    else if (c === "EHOSTUNREACH" || c === "ENETUNREACH" || c === "EADDRNOTAVAIL") finish("unreachable");
    else if (c === "ETIMEDOUT") finish("timeout");
    else finish("error:" + (c || "unknown"));
  });
}
setTimeout(() => process.exit(2), (targets.length + 1) * 3500);
'

PY_PROBE='
import socket, sys, errno, signal

targets = sys.argv[1:]
signal.alarm((len(targets) + 1) * 4)

def dns_probe():
    try:
        socket.getaddrinfo("example.com", 443)
        print("dns:lookup dns:ok")
    except Exception:
        print("dns:lookup dns:fail")

for t in targets:
    host, port = t.rsplit(":", 1)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(3)
    try:
        sock.connect((host, int(port)))
        print(f"{host}:{port} connected")
    except socket.timeout:
        print(f"{host}:{port} timeout")
    except OSError as e:
        if e.errno == errno.ECONNREFUSED:
            print(f"{host}:{port} refused")
        elif e.errno in (errno.EHOSTUNREACH, errno.ENETUNREACH, errno.EADDRNOTAVAIL):
            print(f"{host}:{port} unreachable")
        elif e.errno == errno.ETIMEDOUT:
            print(f"{host}:{port} timeout")
        else:
            print(f"{host}:{port} error:{errno.errorcode.get(e.errno) or e.errno or type(e).__name__}")
    finally:
        sock.close()
dns_probe()
sys.exit(0)
'

extract() {
  echo "$1" | tr -s ' \n' '\n' | grep -v '^$' | while IFS=: read -r h p _exp; do echo "$h:$p"; done
}

SERVER_RESULTS=$(extract "$SERVER_TARGETS" | xargs docker compose -f docker-compose.yml exec -T server node -e "$NODE_PROBE" | sed 's/^/server /')
SEARXNG_RESULTS=$(extract "$SEARXNG_TARGETS" | xargs docker compose -f docker-compose.yml exec -T searxng python3 -c "$PY_PROBE" | sed 's/^/searxng /')
RESULTS="$SERVER_RESULTS
$SEARXNG_RESULTS"

printf '%-9s %-32s %-13s %-12s %s\n' "from" "target" "result" "expectation" "verdict"

FAIL=0
evaluate() {
  from="$1"; targets="$2"
  dns_result=$(echo "$RESULTS" | grep "^$from dns:lookup " | awk '{print $3}')
  dns_result=${dns_result:-missing}
  if [ "$dns_result" = "dns:ok" ]; then verdict=PASS; else verdict=FAIL; FAIL=1; fi
  printf '%-9s %-32s %-13s %-12s %s\n' "$from" "dns:lookup" "$dns_result" "control" "$verdict"
  while IFS=: read -r h p exp; do
    [ -n "$h" ] || continue
    result=$(echo "$RESULTS" | grep "^$from $h:$p " | awk '{print $3}')
    result=${result:-missing}
    if [ "$exp" = "control" ]; then
      if [ "$result" = "connected" ]; then verdict=PASS; else verdict=FAIL; FAIL=1; fi
    else
      case "$result" in
        timeout|unreachable) verdict=PASS ;;
        *) verdict=FAIL; FAIL=1 ;;
      esac
    fi
    printf '%-9s %-32s %-13s %-12s %s\n' "$from" "$h:$p" "$result" "$exp" "$verdict"
  done <<EOF
$targets
EOF
}

evaluate server "$SERVER_TARGETS"
evaluate searxng "$SEARXNG_TARGETS"

if [ "$FAIL" -eq 0 ]; then
  echo "EGRESS VERIFICATION PASS"
else
  echo "EGRESS VERIFICATION FAIL" >&2
  exit 1
fi
