#!/usr/bin/env bash
# Foreground launcher for the Doom viewer; works from any directory.
#   ./start.sh          Docker lab with the setup menu (lab/run.py view --menu --open)
#   ./start.sh --matrix simulated placement x strategy matrix (lab/matrix.py, 31 cells)
#   ./start.sh --local  native single-setup viewer (MODE=local); no menu
#   ./start.sh --swarm  real multi-container worker swarm (lab/swarm.py); client page in dist/
# Ctrl-C (or SIGTERM) stops the viewer and cleans up what this script started.
set -u

usage() {
  cat <<'EOF'
Usage: ./start.sh [--local | --matrix | --swarm] [--port PORT] [--no-open]
       ./start.sh --swarm [--workers N] [--slots N] [--scale 1|2x1|2] [--strategy STRAT]
                          [--mode solo|coop|deathmatch] [--public-dht] [--local-only]
                          [--no-public-client] [--no-tui] [--public-url URL] [--port PORT] [--no-open]
       ./start.sh -h | --help

  (default)    Docker lab with the setup menu: python3 lab/run.py view --menu --open.
               Needs Docker Engine with Compose v2. On macOS, when Docker is
               unreachable and Colima is installed, the dedicated 'doomlab'
               profile (override name: DOOM_COLIMA_PROFILE) is started or reused with --activate=false and DOCKER_HOST
               set for this run only (no global Docker/Colima change). An explicit
               DOCKER_HOST or DOCKER_CONTEXT is never overridden. There is no
               silent fallback to --local.
  --matrix     Docker lab with the SIMULATED placement matrix: 31 cells (local,
               container, building, region, remote-region, mixed rows over the
               full, split, tiles, race-full, race-tiles, adaptive columns), each
               link shaped by symmetric netem on one host. Every simulated label
               says SIMULATED; nothing is a physical measurement. Runs
               python3 lab/matrix.py. Needs the same Docker engine as the default.
  --local      Native single-setup viewer (MODE=local). It is NOT the multi-setup
               menu. npm ci and engine/build.sh run only when dependencies or the
               native engine are missing or stale.
  --swarm      Real multi-container Doom swarm: one gateway and N direct-TCP worker
               containers, run by python3 lab/swarm.py. Needs the same Docker engine
               as the default. The client page, node bundle and worker join key are
               written to dist/ (plus dist/swarm-join.txt when --public-dht is used).
               Mutually exclusive with --local and --matrix.
  --workers N  Worker containers, 1-64 (default 4). --swarm only.
  --slots N    Slots per worker, 1-16 (default 4). --swarm only.
  --scale S    Tile scale: 1, 2x1 or 2 (default 2). --swarm only.
  --strategy S Tile strategy: full, split, tiles, race-full, race-tiles or adaptive
               (default split). --swarm only.
  --mode M     Game mode: solo, coop or deathmatch (default coop). --swarm only.
  --public-dht Gateway joins the public HyperDHT and a host-side DHT bridge
               (swarm/dht-bridge.mjs) writes the join code to dist/swarm-join.txt.
               Worker containers stay on direct TCP (DISABLE_DHT=1) inside the
               internal data network. --swarm only.
  --local-only Publish the gateway on 127.0.0.1 only (default 0.0.0.0). --swarm only.
  --no-public-client
               Disable GET / and /client.html on the gateway so invite tokens are
               only distributed out-of-band via dist/doom-client.html or
               dist/swarm-join.txt. --swarm only.
  --no-tui     Skip the live terminal dashboard (swarm/monitor.mjs) and wait on the
               containers with plain Docker Compose output. --swarm only.
  --public-url URL
               Public ws:// or wss:// endpoint baked first into dist/doom-client.html.
               --swarm only.
  --port PORT  Viewer port, 1-65535 (default 8080). On 127.0.0.1 by default; with
               --swarm the gateway binds 0.0.0.0 unless --local-only is given.
  --no-open    Do not open a browser after the viewer is ready.
  -h, --help   Show this help and exit.

The viewer runs in the foreground. Ctrl-C or SIGTERM stops it and cleans up.
EOF
}

die() { printf 'start.sh: %s\n' "$*" >&2; exit 1; }
say() { printf 'start.sh: %s\n' "$*"; }
bad_usage() { printf 'start.sh: %s\n\n' "$*" >&2; usage >&2; exit 2; }

# ---- arguments (validated before any work) ----------------------------------
mode=docker
port=8080
open_browser_wanted=1
swarm_workers=
swarm_slots=
swarm_scale=
swarm_strategy=
swarm_mode=
swarm_mode_set=0
swarm_public_dht=0
swarm_local_only=0
swarm_no_public_client=0
swarm_no_tui=0
swarm_public_url=
swarm_public_url_set=0
swarm_flags=
set_mode() {
  [ "$mode" = docker ] || [ "$mode" = "$1" ] || bad_usage "--local, --matrix and --swarm are mutually exclusive"
  mode=$1
}
value_for() { [ $# -ge 2 ] || bad_usage "$1 requires a value"; }
while [ $# -gt 0 ]; do
  case $1 in
    --local) set_mode local ;;
    --matrix) set_mode matrix ;;
    --swarm) set_mode swarm ;;
    --no-open) open_browser_wanted=0 ;;
    --workers)
      value_for "$@"
      swarm_workers=$2
      swarm_flags="$swarm_flags --workers"
      shift
      ;;
    --workers=*) swarm_workers=${1#--workers=}; swarm_flags="$swarm_flags --workers" ;;
    --slots)
      value_for "$@"
      swarm_slots=$2
      swarm_flags="$swarm_flags --slots"
      shift
      ;;
    --slots=*) swarm_slots=${1#--slots=}; swarm_flags="$swarm_flags --slots" ;;
    --scale)
      value_for "$@"
      swarm_scale=$2
      swarm_flags="$swarm_flags --scale"
      shift
      ;;
    --scale=*) swarm_scale=${1#--scale=}; swarm_flags="$swarm_flags --scale" ;;
    --strategy)
      value_for "$@"
      swarm_strategy=$2
      swarm_flags="$swarm_flags --strategy"
      shift
      ;;
    --strategy=*) swarm_strategy=${1#--strategy=}; swarm_flags="$swarm_flags --strategy" ;;
    --mode)
      value_for "$@"
      swarm_mode=$2
      swarm_mode_set=1
      swarm_flags="$swarm_flags --mode"
      shift
      ;;
    --mode=*)
      swarm_mode=${1#--mode=}
      swarm_mode_set=1
      swarm_flags="$swarm_flags --mode"
      ;;
    --public-dht) swarm_public_dht=1; swarm_flags="$swarm_flags --public-dht" ;;
    --local-only) swarm_local_only=1; swarm_flags="$swarm_flags --local-only" ;;
    --no-public-client) swarm_no_public_client=1; swarm_flags="$swarm_flags --no-public-client" ;;
    --no-tui) swarm_no_tui=1; swarm_flags="$swarm_flags --no-tui" ;;
    --public-url)
      value_for "$@"
      swarm_public_url=$2
      swarm_public_url_set=1
      swarm_flags="$swarm_flags --public-url"
      shift
      ;;
    --public-url=*)
      swarm_public_url=${1#--public-url=}
      swarm_public_url_set=1
      swarm_flags="$swarm_flags --public-url"
      ;;
    --port)
      [ $# -ge 2 ] || bad_usage "--port requires a value"
      port=$2
      shift
      ;;
    --port=*) port=${1#--port=} ;;
    -h|--help) usage; exit 0 ;;
    *) bad_usage "unknown argument: $1" ;;
  esac
  shift
done
case $port in
  ''|*[!0-9]*) bad_usage "--port expects an integer 1-65535, got '$port'" ;;
esac
[ ${#port} -le 5 ] || bad_usage "--port expects an integer 1-65535, got '$port'"
port=$((10#$port))
if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
  bad_usage "--port expects an integer 1-65535, got '$port'"
fi

# Swarm-only options are refused outside --swarm, and their values are checked here.
if [ -n "$swarm_flags" ] && [ "$mode" != swarm ]; then
  bad_usage "${swarm_flags# } requires --swarm"
fi
if [ "$mode" = swarm ]; then
  if [ -n "$swarm_workers" ]; then
    case $swarm_workers in
      ''|*[!0-9]*) bad_usage "--workers expects an integer 1-64, got '$swarm_workers'" ;;
    esac
    swarm_workers=$((10#$swarm_workers))
    [ "$swarm_workers" -ge 1 ] && [ "$swarm_workers" -le 64 ] || bad_usage "--workers expects an integer 1-64, got '$swarm_workers'"
  fi
  if [ -n "$swarm_slots" ]; then
    case $swarm_slots in
      ''|*[!0-9]*) bad_usage "--slots expects an integer 1-16, got '$swarm_slots'" ;;
    esac
    swarm_slots=$((10#$swarm_slots))
    [ "$swarm_slots" -ge 1 ] && [ "$swarm_slots" -le 16 ] || bad_usage "--slots expects an integer 1-16, got '$swarm_slots'"
  fi
  if [ -n "$swarm_scale" ]; then
    case $swarm_scale in
      1|2x1|2) ;;
      *) bad_usage "--scale expects 1, 2x1 or 2, got '$swarm_scale'" ;;
    esac
  fi
  if [ -n "$swarm_strategy" ]; then
    case $swarm_strategy in
      full|split|tiles|race-full|race-tiles|adaptive) ;;
      *) bad_usage "--strategy expects full, split, tiles, race-full, race-tiles or adaptive, got '$swarm_strategy'" ;;
    esac
  fi
  if [ "$swarm_mode_set" = 1 ]; then
    case $swarm_mode in
      solo|coop|deathmatch) ;;
      *) bad_usage "--mode expects solo, coop or deathmatch, got '$swarm_mode'" ;;
    esac
  fi
  if [ "$swarm_public_url_set" = 1 ]; then
    case $swarm_public_url in
      ws://* | wss://*)
        url_rest=${swarm_public_url#*://}
        url_host=${url_rest%%[/?#]*}
        case $url_host in
          ''|:*) bad_usage "--public-url must be a ws:// or wss:// URL with a non-empty host, got '$swarm_public_url'" ;;
        esac
        case $swarm_public_url in
          *[[:space:]]*) bad_usage "--public-url must not contain whitespace, got '$swarm_public_url'" ;;
        esac
        ;;
      *) bad_usage "--public-url must be a ws:// or wss:// URL with a non-empty host, got '$swarm_public_url'" ;;
    esac
  fi
fi

# ---- locate the checkout, whatever the current directory ---------------------
self=$0
while [ -L "$self" ]; do
  target=$(readlink "$self") || break
  case $target in
    /*) self=$target ;;
    */*) self=${self%/*}/$target ;;
    *) self=$target ;;
  esac
done
case $self in
  */*) dir=${self%/*} ;;
  *) dir=. ;;
esac
[ -n "$dir" ] || dir=/
root=$(CDPATH='' cd -- "$dir" && pwd -P) || die "cannot resolve the script directory"
cd "$root" || die "cannot enter $root"
[ -f lab/run.py ] && [ -f app/server.mjs ] \
  || die "incomplete checkout: $root must contain lab/run.py and app/server.mjs"

url="http://127.0.0.1:$port/"

# Open the URL in the background, best effort, never fail the launch.
open_browser() {
  [ "$open_browser_wanted" = 1 ] || return 0
  if [ "$(uname -s)" = Darwin ] && command -v open >/dev/null 2>&1; then
    open "$1" >/dev/null 2>&1 &
  elif command -v xdg-open >/dev/null 2>&1 && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
    xdg-open "$1" >/dev/null 2>&1 &
  fi
  return 0
}

# ---- Docker lab (default) ----------------------------------------------------
docker_up() {
  command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1
}

# Only on macOS, only with Colima installed, and only when no explicit Docker
# host/context was set (the caller checks that). Returns 0 with DOCKER_HOST
# exported for this process; never changes the default profile or context.
colima_doomlab() {
  # DOOM_COLIMA_PROFILE overrides the isolated profile name (default doomlab).
  profile=${DOOM_COLIMA_PROFILE:-doomlab}
  case $profile in
    -*|*[!A-Za-z0-9._-]*)
      die "invalid DOOM_COLIMA_PROFILE '$profile': use letters, digits, '.', '_' or '-' (not starting with '-')" ;;
  esac
  [ "$(uname -s)" = Darwin ] || { say "Colima fallback is macOS-only"; return 1; }
  command -v colima >/dev/null 2>&1 || { say "Colima is not installed (brew install colima)"; return 1; }
  socket="$HOME/.colima/$profile/docker.sock"
  if colima status "$profile" >/dev/null 2>&1; then
    say "reusing running Colima profile '$profile'"
  else
    say "starting Colima profile '$profile' (isolated, not activated; first start can take minutes)"
    colima start "$profile" --activate=false --ssh-config=false --template=false \
      --mount none --cpus 4 --memory 6 --disk 32 \
      || { say "colima start $profile failed"; return 1; }
  fi
  if DOCKER_HOST="unix://$socket" docker info >/dev/null 2>&1; then
    export DOCKER_HOST="unix://$socket"
    say "using Colima '$profile' through DOCKER_HOST for this run only"
    return 0
  fi
  say "Colima '$profile' Docker socket is not answering at $socket"
  return 1
}

run_docker() {
  lab_name=$1
  lab_script=$2
  [ -f "$lab_script" ] || die "incomplete checkout: $lab_script is missing"
  command -v python3 >/dev/null 2>&1 \
    || die "python3 is required for the Docker lab (install Python 3, or use --local)"
  if [ -n "${DOCKER_HOST:-}" ] || [ -n "${DOCKER_CONTEXT:-}" ]; then
    docker_up || die "the Docker engine selected by DOCKER_HOST/DOCKER_CONTEXT is unreachable; fix it or run ./start.sh --local. Explicit settings are not overridden."
  elif ! docker_up; then
    colima_doomlab || die "no reachable Docker engine. Start Docker, or run ./start.sh --local for the single-setup native viewer (no menu)."
  fi
  docker compose version >/dev/null 2>&1 \
    || die "Docker Compose v2 is required (docker compose version failed)"

  if [ "$lab_script" = lab/swarm.py ]; then
    say "$lab_name: the client page is written to dist/doom-client.html (Ctrl-C stops and removes the swarm)"
    cmd=(python3 lab/swarm.py --port "$port")
    [ -z "$swarm_workers" ] || cmd+=(--workers "$swarm_workers")
    [ -z "$swarm_slots" ] || cmd+=(--slots "$swarm_slots")
    [ -z "$swarm_scale" ] || cmd+=(--scale "$swarm_scale")
    [ -z "$swarm_strategy" ] || cmd+=(--strategy "$swarm_strategy")
    [ -z "$swarm_mode" ] || cmd+=(--mode "$swarm_mode")
    [ "$swarm_public_dht" = 1 ] && cmd+=(--public-dht)
    [ "$swarm_local_only" = 1 ] && cmd+=(--local-only)
    [ "$swarm_no_public_client" = 1 ] && cmd+=(--no-public-client)
    [ "$swarm_no_tui" = 1 ] && cmd+=(--no-tui)
    [ -z "$swarm_public_url" ] || cmd+=(--public-url "$swarm_public_url")
    if [ "$open_browser_wanted" = 1 ]; then
      cmd+=(--open)
    fi
    exec "${cmd[@]}"
  fi
  say "$lab_name: $url (the browser opens once the lab is ready; Ctrl-C stops it)"
  if [ "$lab_script" = lab/matrix.py ]; then
    cmd=(python3 lab/matrix.py --port "$port")
  else
    cmd=(python3 lab/run.py view --menu --port "$port")
  fi
  if [ "$open_browser_wanted" = 1 ]; then
    cmd+=(--open)
  fi
  exec "${cmd[@]}"
}

# ---- native single-setup viewer (--local) -----------------------------------
port_busy() {
  node -e 'const s = require("node:net").connect(Number(process.argv[1]), "127.0.0.1");
    s.setTimeout(1000, () => { s.destroy(); process.exit(1); });
    s.on("connect", () => process.exit(0)); s.on("error", () => process.exit(1));' "$port"
}

ensure_deps() {
  stamp=node_modules/.doom-deps-stamp
  if [ -f "$stamp" ] && cat package.json package-lock.json | cmp -s - "$stamp"; then
    say "npm dependencies up to date; npm ci skipped"
    return 0
  fi
  say "installing npm dependencies (npm ci)"
  npm ci || die "npm ci failed (see output above)"
  cat package.json package-lock.json > "$stamp" || die "cannot write $stamp"
}

ensure_engine() {
  bin=build/doom-worker
  wad=build/freedoom1.wad
  if [ -x "$bin" ] && [ -r "$wad" ] \
     && [ ! engine/build.sh -nt "$bin" ] && [ ! engine/worker.c -nt "$bin" ] \
     && [ ! engine/doomgeneric.patch -nt "$bin" ]; then
    say "native engine up to date; build skipped"
    return 0
  fi
  missing=
  for tool in "${CC:-cc}" curl tar patch unzip; do
    command -v "$tool" >/dev/null 2>&1 || missing="$missing $tool"
  done
  command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || missing="$missing sha256sum/shasum"
  [ -z "$missing" ] || die "the native engine build needs:$missing (install them, or see README)"
  say "building the native engine (first run downloads pinned DoomGeneric and Freedoom)"
  bash engine/build.sh || die "engine build failed (see output above)"
  [ -x "$bin" ] && [ -r "$wad" ] || die "engine build did not produce $bin and $wad"
}

cleanup() {
  trap - EXIT
  if [ -n "${server_pid:-}" ] && kill -0 "$server_pid" 2>/dev/null; then
    kill -TERM "$server_pid" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$server_pid" 2>/dev/null || break
      sleep 0.5
    done
    if kill -0 "$server_pid" 2>/dev/null; then
      kill -KILL "$server_pid" 2>/dev/null
    fi
    wait "$server_pid" 2>/dev/null
  fi
}

run_local() {
  command -v node >/dev/null 2>&1 || die "Node.js 22 or newer is required (install it, or use the Docker default)"
  node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null) || node_major=0
  [ "$node_major" -ge 22 ] 2>/dev/null \
    || die "Node.js 22 or newer is required; found $(node -v 2>/dev/null || echo none)"
  command -v npm >/dev/null 2>&1 || die "npm is required for --local"
  if port_busy; then
    die "127.0.0.1:$port is already in use; choose another with --port N"
  fi
  ensure_deps
  ensure_engine

  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  MODE=local HOST=127.0.0.1 PORT="$port" \
    DOOM_ENGINE="$root/build/doom-worker" DOOM_WAD="$root/build/freedoom1.wad" \
    node app/server.mjs &
  server_pid=$!

  attempts=0
  until node -e 'fetch(process.argv[1]).then(() => process.exit(0), () => process.exit(1))' "$url" >/dev/null 2>&1; do
    if ! kill -0 "$server_pid" 2>/dev/null; then
      wait "$server_pid"
      status=$?
      server_pid=
      die "viewer exited during startup (status $status); see output above"
    fi
    attempts=$((attempts + 1))
    [ "$attempts" -lt 120 ] || die "viewer did not answer at $url within 60 s"
    sleep 0.5
  done

  say "Doom local viewer (native single setup, not the multi-setup menu): $url"
  say "Ctrl-C stops the viewer"
  open_browser "$url"
  wait "$server_pid"
  status=$?
  server_pid=
  exit "$status"
}

case $mode in
  local) run_local ;;
  matrix) run_docker "Doom simulated matrix viewer" lab/matrix.py ;;
  swarm) run_docker "Doom swarm launcher" lab/swarm.py ;;
  *) run_docker "Doom menu viewer" lab/run.py ;;
esac
