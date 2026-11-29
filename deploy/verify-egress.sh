#!/bin/sh
# Verifies host-level egress isolation from inside the server container.
# Run on the host AFTER `docker compose up -d` and after applying
# egress-firewall.example.sh. Exits non-zero if any blocked target is reachable.
set -eu

cd "$(dirname "$0")"

EDGE_GW=$(docker network inspect omnispark_edge --format '{{(index .IPAM.Config 0).Gateway}}')
HOST_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.*src \([0-9.]*\).*/\1/p' | head -1)

TARGETS="
169.254.169.254:80:blocked
100.100.100.200:80:blocked
${EDGE_GW}:22:blocked
${EDGE_GW}:8787:blocked
172.17.0.1:22:blocked
10.0.0.1:80:blocked
192.168.0.1:80:blocked
1.1.1.1:443:control
"
if [ -n "$HOST_IP" ]; then
  TARGETS="${HOST_IP}:22:blocked
$TARGETS"
else
  echo "warning: could not determine host primary IPv4 — skipping that target" >&2
fi

PROBE='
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

# shellcheck disable=SC2086
RESULTS=$(echo "$TARGETS" | tr -s ' \n' '\n' | grep -v '^$' | while IFS=: read -r h p _exp; do echo "$h:$p"; done | \
  xargs docker compose -f docker-compose.yml exec -T server node -e "$PROBE")

FAIL=0
DNS_RESULT=$(echo "$RESULTS" | grep '^dns:lookup ' | awk '{print $2}')
if [ "$DNS_RESULT" = "dns:ok" ]; then
  echo "dns:lookup                              $DNS_RESULT       control      PASS"
else
  echo "dns:lookup                              ${DNS_RESULT:-missing}     control      FAIL — container DNS broken"
fi
echo "target                                result        expectation  verdict"
echo "$TARGETS" | tr -s ' \n' '\n' | grep -v '^$' | while IFS=: read -r h p exp; do
  result=$(echo "$RESULTS" | grep "^$h:$p " | awk '{print $2}')
  result=${result:-missing}
  if [ "$exp" = "control" ]; then
    if [ "$result" = "connected" ]; then verdict=PASS; else verdict=FAIL; fi
  else
    case "$result" in
      timeout|unreachable) verdict=PASS ;;
      *) verdict=FAIL ;;
    esac
  fi
  printf '%-35s %-13s %-12s %s\n' "$h:$p" "$result" "$exp" "$verdict"
done

# evaluate pass/fail in this shell (subshell above can't propagate)
while IFS=: read -r h p exp; do
  [ -n "$h" ] || continue
  result=$(echo "$RESULTS" | grep "^$h:$p " | awk '{print $2}')
  result=${result:-missing}
  if [ "$exp" = "control" ]; then
    [ "$result" = "connected" ] || FAIL=1
  else
    case "$result" in
      timeout|unreachable) : ;;
      *) FAIL=1 ;;
    esac
  fi
done <<EOF
$TARGETS
EOF

[ "$DNS_RESULT" = "dns:ok" ] || FAIL=1
if [ "$FAIL" -eq 0 ]; then
  echo "EGRESS VERIFICATION PASS"
else
  echo "EGRESS VERIFICATION FAIL" >&2
  exit 1
fi
