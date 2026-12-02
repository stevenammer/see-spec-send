#!/bin/sh
# Control script for the hosted demo. Run it from anywhere; it works on this folder's compose.yaml.
#   demo.sh build                 build the image (add PLATFORM=linux/arm64 to cross-build; needs buildx)
#   demo.sh init                  first install only: create and seed the database
#   demo.sh up                    start app, worker and tunnel
#   demo.sh reset [--force]       daily reset (guards are in reset.js); stops the stack only if the guards pass
#   demo.sh invite NAME [leader]  one-time invite for a named reviewer, valid 24h (the daily reset deletes unredeemed ones)
#   demo.sh kill set|clear|status the kill switch (stops runs, refuses new spend)
#   demo.sh down                  stop everything (data volume kept)
#   demo.sh tool ARGS...          one-off `node ARGS` in the locked-down tools container
# Quick-tunnel mode (free path): put SSS_MODE=quicktunnel in demo.env. Then compose.quicktunnel.yaml is used, `up` starts
# the tunnel first and the app with the tunnel's address as its origin, `reset` leaves the tunnel running (so the
# address does not change), and these exist too:
#   demo.sh url                   print the current tunnel address (also saved to tunnel-url.txt); live mode prints a second line,
#                                 the bundle (try) tunnel address, saved to bundle-url.txt
#   demo.sh sync-origin           if the address changed, write it to demo.env and restart app+worker with it
# Live mode (real model lane, docs/DEPLOY_LIVE_DEMO.md): put SSS_MODE=live in demo.env. It is quick-tunnel mode with
# compose.live.yaml, and the gateway, worker and watchdog run on the host as systemd units (sss-live.target). Extra commands:
#   demo.sh live-profile ARGS...  run deploy/hosted-demo/live-profile.js (apply | verify) inside the tools container
#   demo.sh live-start|live-stop  start or stop sss-live.target (the three host units)
#   demo.sh rollback-fixture      ONE COMMAND back to the canned fixture demo: stops the live units, writes SSS_MODE=quicktunnel
#                                 into demo.env, and restarts the app on the fixture stack. Keeps the live database untouched.
# COMPOSE_EXTRA="-f compose.local.yaml" and SERVICES="app worker" are for the local rehearsal described in docs/HOSTED_DEMO.md.
set -u
cd "$(dirname "$0")" || exit 1
QT=0; LIVE=0
[ -f demo.env ] && grep -q '^SSS_MODE=quicktunnel[[:space:]]*$' demo.env && QT=1
[ -f demo.env ] && grep -q '^SSS_MODE=live[[:space:]]*$' demo.env && { QT=1; LIVE=1; }
if [ "$QT" = 1 ]; then
  if [ "$LIVE" = 1 ]; then COMPOSE_EXTRA="${COMPOSE_EXTRA:--f compose.live.yaml}"; else COMPOSE_EXTRA="${COMPOSE_EXTRA:--f compose.quicktunnel.yaml}"; fi
  export SSS_COMPOSE_FILE="${COMPOSE_EXTRA#-f }"
  # Never stop the tunnel on reset: a restarted quick tunnel gets a new address and every sent link would break.
  if [ "$LIVE" = 1 ]; then RESET_SERVICES="${SERVICES:-app}"; else RESET_SERVICES="${SERVICES:-app worker}"; fi
  # Reset and sync-origin must not overlap.
  if [ -z "${SSS_DEMO_LOCKED:-}" ] && command -v flock >/dev/null 2>&1; then
    case "${1:-}" in up|reset|sync-origin) SSS_DEMO_LOCKED=1 exec flock .demo.lock "$PWD/$(basename "$0")" "$@" ;; esac
  fi
else
  RESET_SERVICES="${SERVICES:-}"
fi
C="docker compose ${COMPOSE_EXTRA:--f compose.yaml}"
[ -f demo.env ] && C="docker compose --env-file demo.env ${COMPOSE_EXTRA:--f compose.yaml}"
SERVICES="${SERVICES:-}"
tool() { $C run --rm --no-deps -T tools "$@"; }
# Live mode only. The host units open the same database file, so they must be stopped around a reset and started after it.
live_units() { [ "$LIVE" = 1 ] || return 0; command -v systemctl >/dev/null 2>&1 || { echo "systemctl not found; start or stop sss-live.target yourself" >&2; return 0; }; systemctl "$1" sss-live.target; }

# Quick tunnel: wait for the address, record it in demo.env, then (re)start app and worker. Compose recreates the
# app only when its command (the origin) changed. The tunnel container is never touched here.
qt_sync() {
  ./tunnel-url.sh --quiet --set-origin demo.env; rc=$?
  if [ "$LIVE" = 1 ]; then
    # Second tunnel: the isolated bundle origin. Either address changing restarts the app (the only thing that reads them).
    SSS_TUNNEL_SERVICE=cloudflared-bundle SSS_TUNNEL_METRICS=20242 SSS_ORIGIN_KEY=SSS_BUNDLE_ORIGIN SSS_URL_FILE=./bundle-url.txt \
      ./tunnel-url.sh --quiet --set-origin demo.env; brc=$?
    case $brc in 0) ;; 10) [ "$rc" = 0 ] && rc=10 ;; *) return "$brc" ;; esac
  fi
  case $rc in
    0) return 0 ;;
    10) echo "tunnel address changed: $(cat tunnel-url.txt) $(cat bundle-url.txt 2>/dev/null); restarting app with the new origin" >&2
        if [ "$LIVE" = 1 ]; then docker compose --env-file demo.env ${COMPOSE_EXTRA} up -d --no-deps app
        else docker compose --env-file demo.env ${COMPOSE_EXTRA:--f compose.quicktunnel.yaml} up -d --no-deps app worker; fi ;;
    *) return "$rc" ;;
  esac
}

case "${1:-}" in
  build)
    if [ -n "${PLATFORM:-}" ]; then docker buildx build --platform "$PLATFORM" --load -t sss-demo:local -f ../../Dockerfile ../..
    else $C build app; fi ;;
  init) tool deploy/hosted-demo/reset.js --init ;;
  up)
    if [ "$QT" = 1 ]; then
      if [ "$LIVE" = 1 ]; then $C up -d netns cloudflared cloudflared-bundle || exit 1; else $C up -d netns cloudflared || exit 1; fi
      i=0; until ./tunnel-url.sh --quiet >/dev/null 2>&1 && { [ "$LIVE" != 1 ] || SSS_TUNNEL_SERVICE=cloudflared-bundle SSS_TUNNEL_METRICS=20242 SSS_ORIGIN_KEY=SSS_BUNDLE_ORIGIN SSS_URL_FILE=./bundle-url.txt ./tunnel-url.sh --quiet >/dev/null 2>&1; }; do
        i=$((i + 1)); [ "$i" -le 30 ] || { echo "no tunnel address after 60s; see: $C logs cloudflared cloudflared-bundle" >&2; exit 1; }
        sleep 2
      done
      qt_sync || exit $?
      if [ "$LIVE" = 1 ]; then $C up -d --remove-orphans app; live_units start; else $C up -d app worker; fi   # no-op when qt_sync already started them with the right origin
      echo "demo address: $(cat tunnel-url.txt)"
      [ "$LIVE" = 1 ] && echo "bundle (try) address: $(cat bundle-url.txt)"
    else $C up -d $SERVICES; fi ;;
  down) live_units stop; $C down ;;
  url) [ "$QT" = 1 ] || { echo "not in quick-tunnel mode (SSS_MODE=quicktunnel in demo.env)" >&2; exit 2; }
       ./tunnel-url.sh
       [ "$LIVE" = 1 ] && SSS_TUNNEL_SERVICE=cloudflared-bundle SSS_TUNNEL_METRICS=20242 SSS_ORIGIN_KEY=SSS_BUNDLE_ORIGIN SSS_URL_FILE=./bundle-url.txt ./tunnel-url.sh ;;
  sync-origin) [ "$QT" = 1 ] || { echo "not in quick-tunnel mode (SSS_MODE=quicktunnel in demo.env)" >&2; exit 2; }; qt_sync ;;
  tool) shift; tool "$@" ;;
  reset)
    shift
    # Guards first, with the app still up: a refusal costs no downtime.
    tool deploy/hosted-demo/reset.js --check "$@" || exit $?
    live_units stop
    $C stop $RESET_SERVICES
    tool deploy/hosted-demo/reset.js "$@"; status=$?
    $C up -d $RESET_SERVICES                # always bring the stack back, whatever the reset said
    live_units start
    exit $status ;;
  live-profile) [ "$LIVE" = 1 ] || { echo "not in live mode (SSS_MODE=live in demo.env)" >&2; exit 2; }; shift; tool deploy/hosted-demo/live-profile.js "$@" ;;
  live-start) [ "$LIVE" = 1 ] || { echo "not in live mode (SSS_MODE=live in demo.env)" >&2; exit 2; }; live_units start ;;
  live-stop) [ "$LIVE" = 1 ] || { echo "not in live mode (SSS_MODE=live in demo.env)" >&2; exit 2; }; live_units stop ;;
  rollback-fixture)
    # Stop spending first: the three host units are the only things that can reach the model provider.
    command -v systemctl >/dev/null 2>&1 && systemctl stop sss-live.target
    [ -f demo.env ] || { echo "no demo.env" >&2; exit 1; }
    tmp=$(mktemp demo.env.XXXXXX) || exit 1
    { grep -v '^SSS_MODE=' demo.env; echo 'SSS_MODE=quicktunnel'; } > "$tmp" && mv "$tmp" demo.env || exit 1
    $C stop app 2>/dev/null
    docker compose --env-file demo.env -f compose.quicktunnel.yaml up -d --remove-orphans || exit 1
    echo "rolled back: fixture stack is up (canned replies, no model provider). The live database in the host data directory is untouched."
    # Quick-tunnel mode now: make sure the app carries the tunnel's current address.
    exec "$PWD/$(basename "$0")" sync-origin ;;
  invite)
    [ -n "${2:-}" ] || { echo "usage: demo.sh invite NAME [leader]" >&2; exit 2; }
    tool cli.js invite create --role "${3:-member}" --for "$2" --expires 24h ;;
  kill)
    case "${2:-}" in set|clear|status) tool cli.js kill "$2" ;; *) echo "usage: demo.sh kill set|clear|status" >&2; exit 2 ;; esac ;;
  *) sed -n '2,16p' "$0"; exit 2 ;;
esac
