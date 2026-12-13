#!/usr/bin/env bash
# Hermetic tests for ./start.sh. Run: bash test/start.test.sh
# PATH stubs stand in for docker, colima, python3, npm, open, uname and the
# engine build; the script runs from a copy of the checkout whose viewer server
# is a tiny stub. No Docker, npm install, native build, or browser is used.
set -u

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
source_root=$(CDPATH='' cd -- "$here/.." && pwd -P)
work=$(mktemp -d "${TMPDIR:-/tmp}/start-test.XXXXXX") || exit 1
checkout=$work/checkout
stubs=$work/bin
home=$work/home
log=$work/log
out=$work/out
bg_pid=
extra_pids=
pass=0
fail=0

cleanup() {
  if [ -n "$bg_pid" ] && kill -0 "$bg_pid" 2>/dev/null; then
    kill -KILL "$bg_pid" 2>/dev/null
  fi
  for p in $extra_pids; do kill -KILL "$p" 2>/dev/null; done
  cd / && rm -rf "$work"
}
trap cleanup EXIT

mkdir -p "$stubs" "$home" "$checkout/lab" "$checkout/app" "$checkout/engine"
checkout=$(CDPATH='' cd -- "$checkout" && pwd -P)
cd "$work" || exit 1
cp "$source_root/start.sh" "$checkout/start.sh"
chmod +x "$checkout/start.sh"
: > "$checkout/lab/run.py"
: > "$checkout/lab/matrix.py"
: > "$checkout/lab/swarm.py"
printf '{}\n' > "$checkout/package.json"
printf '{}\n' > "$checkout/package-lock.json"
: > "$checkout/engine/worker.c"
: > "$checkout/engine/doomgeneric.patch"

cat > "$checkout/engine/build.sh" <<'EOF'
#!/bin/sh
printf 'build-engine %s\n' "$*" >> "$STUB_LOG"
mkdir -p build
printf '#!/bin/sh\nexit 0\n' > build/doom-worker
chmod +x build/doom-worker
: > build/freedoom1.wad
EOF

cat > "$checkout/app/server.mjs" <<'EOF'
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const log = process.env.STUB_LOG;
const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('stub viewer');
});
server.listen(Number(process.env.PORT), process.env.HOST, () => {
  appendFileSync(log, `server MODE=${process.env.MODE} PORT=${process.env.PORT} HOST=${process.env.HOST} ENGINE=${process.env.DOOM_ENGINE} WAD=${process.env.DOOM_WAD}\n`);
});
process.on('SIGTERM', () => {
  server.close(() => {
    appendFileSync(log, 'server closed\n');
    process.exit(0);
  });
  server.closeAllConnections();
});
EOF

cat > "$stubs/docker" <<'EOF'
#!/bin/sh
printf 'docker %s DOCKER_HOST=%s DOCKER_CONTEXT=%s\n' "$*" "${DOCKER_HOST:-}" "${DOCKER_CONTEXT:-}" >> "$STUB_LOG"
case $1 in
  info)
    case ${STUB_DOCKER:-down} in
      up) exit 0 ;;
      colima) [ "${DOCKER_HOST:-}" = "unix://$HOME/.colima/${DOOM_COLIMA_PROFILE:-doomlab}/docker.sock" ] ;;
      *) exit 1 ;;
    esac ;;
  compose) exit 0 ;;
  *) exit 1 ;;
esac
EOF

cat > "$stubs/colima" <<'EOF'
#!/bin/sh
printf 'colima %s\n' "$*" >> "$STUB_LOG"
case $1 in
  status) [ "${STUB_COLIMA_RUNNING:-0}" = 1 ] ;;
  start) [ "${STUB_COLIMA_START:-ok}" = ok ] ;;
  *) exit 1 ;;
esac
EOF

cat > "$stubs/python3" <<'EOF'
#!/bin/sh
printf 'python3 %s cwd=%s DOCKER_HOST=%s\n' "$*" "$PWD" "${DOCKER_HOST:-}" >> "$STUB_LOG"
exit 0
EOF

cat > "$stubs/open" <<'EOF'
#!/bin/sh
printf 'open %s\n' "$*" >> "$STUB_LOG"
exit 0
EOF

cat > "$stubs/npm" <<'EOF'
#!/bin/sh
printf 'npm %s\n' "$*" >> "$STUB_LOG"
[ "$1" = ci ] || exit 1
mkdir -p node_modules
exit "${STUB_NPM:-0}"
EOF

cat > "$stubs/uname" <<'EOF'
#!/bin/sh
if [ "$1" = -s ] && [ -n "${STUB_UNAME:-}" ]; then
  printf '%s\n' "$STUB_UNAME"
  exit 0
fi
exec /usr/bin/uname "$@"
EOF

for tool in cc curl tar patch unzip; do
  printf '#!/bin/sh\nexit 0\n' > "$stubs/$tool"
done
chmod +x "$stubs"/*

reset() { rm -f "$log" "$out"; }

# run [ENV=VALUE ...] -- ARGS...   runs start.sh in the foreground.
run() {
  local extra=()
  while [ "$1" != "--" ]; do extra+=("$1"); shift; done
  shift
  env -u DOCKER_HOST -u DOCKER_CONTEXT PATH="$stubs:$PATH" HOME="$home" STUB_LOG="$log" \
    ${extra[@]+"${extra[@]}"} "$checkout/start.sh" "$@" >"$out" 2>&1
  rc=$?
}

# start_bg [ENV=VALUE ...] -- ARGS...   runs start.sh in the background.
start_bg() {
  local extra=()
  while [ "$1" != "--" ]; do extra+=("$1"); shift; done
  shift
  env -u DOCKER_HOST -u DOCKER_CONTEXT PATH="$stubs:$PATH" HOME="$home" STUB_LOG="$log" \
    ${extra[@]+"${extra[@]}"} "$checkout/start.sh" "$@" >"$out" 2>&1 &
  bg_pid=$!
}

stop_bg() {
  kill -TERM "$bg_pid" 2>/dev/null
  wait "$bg_pid" 2>/dev/null
  bg_rc=$?
  bg_pid=
}

logs() { grep -qF -- "$1" "$log" 2>/dev/null; }

# await_out PATTERN SECONDS: wait until the captured output contains PATTERN.
await_out() {
  local i=0
  while [ "$i" -lt $(( $2 * 10 )) ]; do
    outhas "$1" && return 0
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}
nolog() { ! logs "$1"; }
outhas() { grep -qF -- "$1" "$out" 2>/dev/null; }
answers() { node -e 'fetch(process.argv[1]).then(() => process.exit(0), () => process.exit(1))' "$1" >/dev/null 2>&1; }

# await PATTERN SECONDS: wait until the log contains PATTERN.
await() {
  local i=0
  while [ "$i" -lt $(( $2 * 10 )) ]; do
    logs "$1" && return 0
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}

expect() {
  local name=$1
  shift
  if "$@"; then
    pass=$((pass + 1))
    printf 'ok - %s\n' "$name"
  else
    fail=$((fail + 1))
    printf 'not ok - %s\n' "$name"
    sed 's/^/    | /' "$out" 2>/dev/null | tail -25
    [ -f "$log" ] && sed 's/^/    log| /' "$log" | tail -25
  fi
}

usage_error() {
  reset
  run -- "$@"
  expect "rejects: $*" [ "$rc" -eq 2 ]
  expect "no work for: $*" [ ! -s "$log" ]
}

# ---- help and argument validation: no work at all ---------------------------
reset
run -- -h
expect "help exits 0" [ "$rc" -eq 0 ]
expect "help prints usage" outhas "Usage: ./start.sh"
expect "help documents --public-url" outhas "--public-url URL"
expect "help documents --mode" outhas "--mode M"
expect "help mentions dist/swarm-join.txt" outhas "dist/swarm-join.txt"
expect "help does no work" [ ! -s "$log" ]
reset
run -- --help
expect "--help exits 0" [ "$rc" -eq 0 ]

usage_error --bogus
usage_error --port 0
usage_error --port 65536
usage_error --port abc
usage_error --port 99999999999999999999
usage_error --port=
usage_error --port
usage_error --no-open=yes

# ---- default Docker menu launch ---------------------------------------------
reset
run STUB_DOCKER=up --
expect "default launches docker menu" [ "$rc" -eq 0 ]
expect "default runs view --menu --open on 8080" logs "python3 lab/run.py view --menu --port 8080 --open cwd=$checkout"
expect "runs from the checkout regardless of cwd" logs "cwd=$checkout"
expect "docker path never runs the local server" nolog "server MODE"
expect "docker path never runs npm" nolog "npm ci"

reset
run STUB_DOCKER=up -- --no-open --port 9123
expect "--no-open omits --open and honors --port" logs "python3 lab/run.py view --menu --port 9123 cwd="
expect "--no-open really omits --open" nolog "--port 9123 --open"

reset
run STUB_DOCKER=up -- --port=7001
expect "--port=N form is accepted" logs "python3 lab/run.py view --menu --port 7001 --open cwd="

# ---- --matrix: simulated placement matrix (same Docker endpoint rules) ----
usage_error --matrix --local
usage_error --local --matrix

reset
run STUB_DOCKER=up -- --matrix
expect "matrix launches the simulated matrix" [ "$rc" -eq 0 ]
expect "matrix runs lab/matrix.py on 8080 with --open" logs "python3 lab/matrix.py --port 8080 --open cwd=$checkout"
expect "matrix is labelled as simulated" outhas "Doom simulated matrix viewer: http://127.0.0.1:8080/"
expect "matrix never runs the menu lab" nolog "lab/run.py"
expect "matrix never runs the local server" nolog "server MODE"

reset
run STUB_DOCKER=up -- --matrix --no-open --port 9125
expect "matrix honors --no-open and --port" logs "python3 lab/matrix.py --port 9125 cwd="
expect "matrix --no-open omits --open" nolog "--port 9125 --open"

reset
run STUB_DOCKER=down STUB_UNAME=Linux -- --matrix
expect "matrix without Docker fails" [ "$rc" -eq 1 ]
expect "matrix without Docker is actionable" outhas "no reachable Docker engine"
expect "matrix without Docker never runs the lab" nolog "python3"
expect "matrix without Docker never runs local" nolog "server MODE"

reset
run STUB_DOCKER=colima STUB_UNAME=Darwin STUB_COLIMA_RUNNING=1 -- --matrix
expect "matrix reuses the scoped doomlab engine" [ "$rc" -eq 0 ]
expect "matrix uses the scoped doomlab DOCKER_HOST" logs "python3 lab/matrix.py --port 8080 --open cwd=$checkout DOCKER_HOST=unix://$home/.colima/doomlab/docker.sock"
expect "matrix never changes the docker context" nolog "context use"

# ---- Docker endpoint selection: explicit settings are never overridden ----
reset
run STUB_DOCKER=down STUB_UNAME=Darwin STUB_COLIMA_RUNNING=0 DOCKER_HOST=unix:///nonexistent/docker.sock --
expect "explicit DOCKER_HOST unreachable fails" [ "$rc" -eq 1 ]
expect "explicit DOCKER_HOST failure is actionable" outhas "Explicit settings are not overridden"
expect "explicit DOCKER_HOST does not start Colima" nolog "colima"
expect "explicit DOCKER_HOST does not run the lab" nolog "python3"

reset
run STUB_DOCKER=down STUB_UNAME=Darwin STUB_COLIMA_RUNNING=0 DOCKER_CONTEXT=desktop-linux --
expect "explicit DOCKER_CONTEXT unreachable fails" [ "$rc" -eq 1 ]
expect "explicit DOCKER_CONTEXT does not start Colima" nolog "colima"
expect "explicit DOCKER_CONTEXT does not run the lab" nolog "python3"

reset
run STUB_DOCKER=down STUB_UNAME=Linux --
expect "no Docker on Linux fails" [ "$rc" -eq 1 ]
expect "no Docker on Linux points to --local" outhas "--local"
expect "no Docker on Linux never silently runs local" nolog "server MODE"
expect "no Docker on Linux does not run the lab" nolog "python3"
expect "no Docker on Linux never touches Colima" nolog "colima"

reset
run STUB_DOCKER=colima STUB_UNAME=Darwin STUB_COLIMA_RUNNING=0 --
expect "macOS Colima fallback starts succeed" [ "$rc" -eq 0 ]
expect "Colima profile started isolated, not activated" logs "colima start doomlab --activate=false --ssh-config=false --template=false --mount none --cpus 4 --memory 6 --disk 32"
expect "Colima start never activates a context" nolog "--activate=true"
expect "Colima fallback never stops or deletes" nolog "colima delete"
expect "Colima fallback never stops the profile" nolog "colima stop"
expect "docker context is not changed" nolog "context use"
expect "lab receives scoped DOCKER_HOST for doomlab" logs "python3 lab/run.py view --menu --port 8080 --open cwd=$checkout DOCKER_HOST=unix://$home/.colima/doomlab/docker.sock"

reset
run STUB_DOCKER=colima STUB_UNAME=Darwin STUB_COLIMA_RUNNING=1 --
expect "running doomlab profile is reused" [ "$rc" -eq 0 ]
expect "running doomlab profile is not restarted" nolog "colima start"
expect "reused doomlab still scopes DOCKER_HOST" logs "DOCKER_HOST=unix://$home/.colima/doomlab/docker.sock"

reset
run STUB_DOCKER=colima STUB_UNAME=Darwin STUB_COLIMA_RUNNING=0 STUB_COLIMA_START=fail --
expect "failed doomlab start fails" [ "$rc" -eq 1 ]
expect "failed doomlab start is reported" outhas "colima start doomlab failed"
expect "failed doomlab start never runs the menu lab" nolog "python3"
expect "failed doomlab start never runs local" nolog "server MODE"

# ---- DOOM_COLIMA_PROFILE: custom valid profile and invalid-name rejection ----
reset
run STUB_DOCKER=colima STUB_UNAME=Darwin STUB_COLIMA_RUNNING=0 DOOM_COLIMA_PROFILE=lab.test-1_a --
expect "custom Colima profile starts (exit 0)" [ "$rc" -eq 0 ]
expect "custom profile started isolated, not activated" logs "colima start lab.test-1_a --activate=false --ssh-config=false --template=false --mount none --cpus 4 --memory 6 --disk 32"
expect "custom profile never starts the default doomlab" nolog "colima start doomlab"
expect "lab receives DOCKER_HOST for the custom profile" logs "python3 lab/run.py view --menu --port 8080 --open cwd=$checkout DOCKER_HOST=unix://$home/.colima/lab.test-1_a/docker.sock"

reset
run STUB_DOCKER=colima STUB_UNAME=Darwin STUB_COLIMA_RUNNING=1 DOOM_COLIMA_PROFILE=lab.test-1_a --
expect "running custom profile is reused" [ "$rc" -eq 0 ]
expect "reused custom profile is queried by name" logs "colima status lab.test-1_a"
expect "reused custom profile is not restarted" nolog "colima start"

for bad in 'bad name' 'a/b' '../escape' 'x;rm' '-x'; do
  reset
  run STUB_DOCKER=colima STUB_UNAME=Darwin STUB_COLIMA_RUNNING=0 "DOOM_COLIMA_PROFILE=$bad" --
  expect "invalid DOOM_COLIMA_PROFILE rejected cleanly: $bad" [ "$rc" -eq 1 ]
  expect "invalid DOOM_COLIMA_PROFILE is reported: $bad" outhas "invalid DOOM_COLIMA_PROFILE"
  expect "invalid DOOM_COLIMA_PROFILE never touches Colima: $bad" nolog "colima"
  expect "invalid DOOM_COLIMA_PROFILE never runs a lab: $bad" nolog "python3"
done

# ---- --swarm: multi-container launcher (lab/swarm.py), same Docker rules ----
usage_error --swarm --local
usage_error --local --swarm
usage_error --swarm --matrix
usage_error --matrix --swarm
usage_error --workers 3
usage_error --slots 2
usage_error --scale 2
usage_error --strategy split
usage_error --mode coop
usage_error --mode=deathmatch
usage_error --local --mode coop
usage_error --matrix --mode solo
usage_error --public-dht
usage_error --local-only
usage_error --public-url wss://swarm.example/play
usage_error --public-url=wss://swarm.example/play
usage_error --local --public-url wss://swarm.example/play
usage_error --matrix --public-url wss://swarm.example/play
usage_error --matrix --workers 3
usage_error --swarm --workers 0
usage_error --swarm --workers 65
usage_error --swarm --workers x
usage_error --swarm --workers
usage_error --swarm --slots 0
usage_error --swarm --slots 17
usage_error --swarm --scale 3
usage_error --swarm --scale
usage_error --swarm --strategy bogus
usage_error --swarm --strategy
usage_error --swarm --mode bogus
usage_error --swarm --mode
usage_error --swarm --mode=
usage_error --swarm --mode ""
usage_error --swarm --public-url
usage_error --swarm --public-url=
usage_error --swarm --public-url ""
usage_error --swarm --public-url http://swarm.example/play
usage_error --swarm --public-url https://swarm.example/play
usage_error --swarm --public-url ws://
usage_error --swarm --public-url wss://
usage_error --swarm --public-url ws:///play
usage_error --swarm --public-url wss://:8080/play
usage_error --swarm --public-url "wss://swarm.example/has space"

reset
run STUB_DOCKER=up -- --swarm
expect "swarm launches with defaults" [ "$rc" -eq 0 ]
expect "swarm runs lab/swarm.py on 8080 with --open" logs "python3 lab/swarm.py --port 8080 --open cwd=$checkout"
expect "swarm is labelled as the launcher" outhas "Doom swarm launcher: the client page"
expect "swarm never runs the menu lab" nolog "lab/run.py"
expect "swarm never runs the matrix" nolog "lab/matrix.py"
expect "swarm never runs the local server" nolog "server MODE"

reset
run STUB_DOCKER=up -- --swarm --workers 3 --slots 2 --port 9001 --scale 2x1 --strategy tiles --public-dht --local-only --no-open
expect "swarm forwards every option in order" [ "$rc" -eq 0 ]
expect "swarm forwards workers slots port scale strategy and flags" logs "python3 lab/swarm.py --port 9001 --workers 3 --slots 2 --scale 2x1 --strategy tiles --public-dht --local-only cwd=$checkout"
expect "swarm --no-open omits --open" nolog "--port 9001 --workers 3 --slots 2 --scale 2x1 --strategy tiles --public-dht --local-only --open"

reset
run STUB_DOCKER=up -- --swarm --workers=2 --slots=1 --strategy=full --scale=1
expect "swarm accepts the --flag=value forms" logs "python3 lab/swarm.py --port 8080 --workers 2 --slots 1 --scale 1 --strategy full --open cwd="

reset
run STUB_DOCKER=up -- --swarm --public-url wss://swarm.example/play --no-open
expect "swarm forwards --public-url URL" [ "$rc" -eq 0 ]
expect "swarm passes --public-url value to lab/swarm.py" logs "python3 lab/swarm.py --port 8080 --public-url wss://swarm.example/play cwd=$checkout"

reset
run STUB_DOCKER=up -- --swarm --public-url=ws://203.0.113.5:8080/play --no-open
expect "swarm forwards --public-url=URL" [ "$rc" -eq 0 ]
expect "swarm passes --public-url= value to lab/swarm.py" logs "python3 lab/swarm.py --port 8080 --public-url ws://203.0.113.5:8080/play cwd=$checkout"

reset
run STUB_DOCKER=up -- --swarm --mode deathmatch --no-open
expect "swarm forwards --mode M" [ "$rc" -eq 0 ]
expect "swarm passes --mode value to lab/swarm.py" logs "python3 lab/swarm.py --port 8080 --mode deathmatch cwd=$checkout"

reset
run STUB_DOCKER=up -- --swarm --mode=solo --no-open
expect "swarm forwards --mode=M" [ "$rc" -eq 0 ]
expect "swarm passes --mode= value to lab/swarm.py" logs "python3 lab/swarm.py --port 8080 --mode solo cwd=$checkout"

reset
run STUB_DOCKER=up -- --swarm --workers 2 --scale 1 --strategy split --mode coop --no-open
expect "swarm forwards --mode alongside other swarm flags" [ "$rc" -eq 0 ]
expect "swarm passes --mode coop in order" logs "python3 lab/swarm.py --port 8080 --workers 2 --scale 1 --strategy split --mode coop cwd=$checkout"

reset
run STUB_DOCKER=up -- --swarm --no-public-client --no-open
expect "swarm forwards --no-public-client" [ "$rc" -eq 0 ]
expect "swarm passes --no-public-client to lab/swarm.py" logs "python3 lab/swarm.py --port 8080 --no-public-client cwd=$checkout"

reset
run STUB_DOCKER=up -- --no-public-client
expect "--no-public-client requires --swarm" [ "$rc" -eq 2 ]
expect "--no-public-client outside --swarm is reported" outhas "requires --swarm"

reset
run STUB_DOCKER=up -- --swarm --no-tui --no-open
expect "swarm accepts --no-tui" [ "$rc" -eq 0 ]
expect "swarm passes --no-tui to lab/swarm.py" logs "python3 lab/swarm.py --port 8080 --no-tui cwd=$checkout"

reset
run STUB_DOCKER=up -- --no-tui
expect "--no-tui requires --swarm" [ "$rc" -eq 2 ]
expect "--no-tui outside --swarm is reported" outhas "requires --swarm"

reset
run STUB_DOCKER=down STUB_UNAME=Linux -- --swarm
expect "swarm without Docker fails" [ "$rc" -eq 1 ]
expect "swarm without Docker is actionable" outhas "no reachable Docker engine"
expect "swarm without Docker never runs the launcher" nolog "python3"

reset
run STUB_DOCKER=colima STUB_UNAME=Darwin STUB_COLIMA_RUNNING=1 -- --swarm --workers 2
expect "swarm reuses the scoped doomlab engine" [ "$rc" -eq 0 ]
expect "swarm uses the scoped doomlab DOCKER_HOST" logs "python3 lab/swarm.py --port 8080 --workers 2 --open cwd=$checkout DOCKER_HOST=unix://$home/.colima/doomlab/docker.sock"
expect "swarm never changes the docker context" nolog "context use"

# ---- --local: native single setup (background, stubbed deps and build) ----
local_port=18431
rm -rf "$checkout/node_modules" "$checkout/build"
reset
run STUB_UNAME=Darwin STUB_NPM=1 -- --local --port "$local_port" --no-open
expect "failing npm ci fails the launch" [ "$rc" -eq 1 ]
expect "failing npm ci is reported" outhas "npm ci failed"
expect "failing npm ci never builds the engine" nolog "build-engine"
expect "failing npm ci never starts the server" nolog "server MODE"

reset
start_bg STUB_UNAME=Darwin -- --local --port "$local_port"
expect "first --local run reaches the server" await "server MODE=local PORT=$local_port HOST=127.0.0.1 ENGINE=$checkout/build/doom-worker WAD=$checkout/build/freedoom1.wad" 30
expect "first --local run runs npm ci" logs "npm ci"
expect "first --local run builds the engine" logs "build-engine"
expect "first --local run says it is not the menu" await_out "not the multi-setup menu" 10
expect "first --local run prints the URL" await_out "http://127.0.0.1:$local_port/" 10
expect "first --local run answers HTTP" answers "http://127.0.0.1:$local_port/"
expect "first --local run opens the browser after ready" await "open http://127.0.0.1:$local_port/" 5
stop_bg
expect "SIGTERM exits 143" [ "$bg_rc" -eq 143 ]
expect "SIGTERM shuts the server down" logs "server closed"
expect "port is released after cleanup" [ ! -n "$(node -e 'const s=require("node:net").connect(Number(process.argv[1]),"127.0.0.1");s.on("connect",()=>{console.log("open");s.destroy()});s.on("error",()=>{})' "$local_port")" ]

reset
start_bg STUB_UNAME=Darwin -- --local --port "$local_port" --no-open
expect "unchanged rerun reaches the server" await "server MODE=local PORT=$local_port" 30
expect "unchanged rerun skips npm ci" nolog "npm ci"
expect "unchanged rerun reports npm skipped" outhas "npm ci skipped"
expect "unchanged rerun skips the engine build" nolog "build-engine"
expect "unchanged rerun reports build skipped" outhas "build skipped"
expect "--no-open does not open a browser" nolog "open http"
stop_bg
expect "second run also exits 143 on SIGTERM" [ "$bg_rc" -eq 143 ]

sleep 1
touch "$checkout/engine/worker.c"
reset
start_bg STUB_UNAME=Darwin -- --local --port "$local_port" --no-open
expect "newer engine source triggers a rebuild" await "build-engine" 30
expect "engine rebuild does not rerun npm ci" nolog "npm ci"
stop_bg

sleep 1
printf ' \n' >> "$checkout/package-lock.json"
reset
start_bg STUB_UNAME=Darwin -- --local --port "$local_port" --no-open
expect "changed lockfile triggers npm ci" await "npm ci" 30
expect "changed lockfile keeps the built engine" nolog "build-engine"
stop_bg

# A busy port is refused before any install or build work.
node -e 'require("node:net").createServer().listen(18432, "127.0.0.1")' &
extra_pids="$extra_pids $!"
sleep 1
reset
run STUB_UNAME=Darwin -- --local --port 18432 --no-open
expect "busy port fails" [ "$rc" -eq 1 ]
expect "busy port is reported" outhas "already in use"
expect "busy port does no npm work" nolog "npm ci"
expect "busy port does no server work" nolog "server MODE"
kill -KILL "$!" 2>/dev/null
wait "$!" 2>/dev/null

# Missing native toolchain fails clearly, before the build starts.
rm -rf "$checkout/build"
reset
run STUB_UNAME=Darwin CC=/nonexistent/cc-for-test -- --local --port "$local_port" --no-open
expect "missing C compiler fails" [ "$rc" -eq 1 ]
expect "missing toolchain is named" outhas "needs:"
expect "missing toolchain never builds" nolog "build-engine"

# Works from an arbitrary directory: the test cwd is the scratch work dir.
expect "tests ran from a directory other than the checkout" [ "$(pwd -P)" != "$checkout" ]

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
