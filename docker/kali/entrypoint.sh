#!/bin/sh
set -eu

# When the container runs with `--cap-drop ALL` (without `NET_ADMIN`),
# in-container `iptables` commands fail and silently no-op (`|| true`): this
# block is best-effort defense-in-depth, while host-side `KaliRuntime.admitNet`
# is the primary network enforcement gate.
# Entries in `RIONEXT_ALLOW_IPS` may be single IPv4 addresses (e.g. 10.10.1.5)
# or CIDR blocks (e.g. 10.10.0.0/16); `iptables -d "$ip"` accepts both cleanly.
if [ -n "${RIONEXT_ALLOW_IPS:-}" ] && command -v iptables >/dev/null 2>&1; then
  iptables -F OUTPUT 2>/dev/null || true
  iptables -P OUTPUT DROP 2>/dev/null || true
  iptables -A OUTPUT -o lo -j ACCEPT 2>/dev/null || true
  iptables -A OUTPUT -p udp --dport 53 -j ACCEPT 2>/dev/null || true
  iptables -A OUTPUT -p tcp --dport 53 -j ACCEPT 2>/dev/null || true
  old_ifs=$IFS
  IFS=,
  set -f
  for ip in $RIONEXT_ALLOW_IPS; do
    ip=$(printf '%s' "$ip" | tr -d ' \t\r\n')
    case "$ip" in
      ''|*[!0-9./]*) continue ;;
    esac
    iptables -A OUTPUT -d "$ip" -j ACCEPT 2>/dev/null || true
  done
  set +f
  IFS=$old_ifs
fi

# Recording HTTP proxy for Playwright traffic capture.
if [ -x /opt/rionext/traffic-proxy.mjs ] || [ -f /opt/rionext/traffic-proxy.mjs ]; then
  node /opt/rionext/traffic-proxy.mjs >> /var/log/rionext-traffic.log 2>&1 &
  i=0
  while [ "$i" -lt 10 ]; do
    if node -e "fetch('http://127.0.0.1:18766/__rionext_health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
      break
    fi
    i=$((i + 1))
    sleep 0.1
  done
fi

# Persistent Playwright for the agent. Campaign kill removes this process tree with the container.
if [ -x /opt/rionext/pw-daemon.mjs ] || [ -f /opt/rionext/pw-daemon.mjs ]; then
  node /opt/rionext/pw-daemon.mjs >> /var/log/rionext-pw.log 2>&1 &
  i=0
  while [ "$i" -lt 20 ]; do
    if node -e "fetch('http://127.0.0.1:18765/').then(()=>process.exit(0)).catch(()=>process.exit(1))" 2>/dev/null; then
      break
    fi
    i=$((i + 1))
    sleep 0.3
  done
fi

exec "$@"
