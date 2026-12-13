# Session controller and deterministic replay

`session/index.mjs` takes `WIDTH`, `HEIGHT` and the palette size from `shared/tiles.mjs` and re-exports `WIDTH` and `HEIGHT`. It is the server-side backend for `app/` (demo/matrix viewer), not the swarm path (`swarm/gateway.mjs` + `client/`).

`openSession({ mode, bootstrap, stateDir, binary, wad })` opens a fresh timeline
from tic 1. It uses `MODE` (default `local`), `DHT_BOOTSTRAP`, `STATE_DIR`
(default `/state`), `DOOM_ENGINE`, and `DOOM_WAD` as option defaults. Remote
modes read the requested renderer keys from `STATE_DIR`. The caller can issue
`step` calls without awaiting prior responses, but must submit all commands in
consecutive order, bound its own pending work, and decide whether a completed
frame is still useful for presentation.

Recovery attempts to open all three links at startup. The active pair can run
without a spare, but `spareReady` is false until a shadow reply has passed
sequence, dimensions, and same-tic palette checks and the left and spare links
remain healthy with queue capacity. `useSpare()` throws if unavailable. A
successful call selects the spare starting with the next `step`; repeats are
idempotent. In-flight frames keep their assignment. Healthy links, including
the now-inactive right, continue receiving every ordered command. A failed or
backlogged link is disconnected and cannot rejoin the current timeline. No
automatic fallback or skipped commands. Close the session when done.

```sh
MODE=local node session/bench.mjs --frames 120
MODE=recovery DHT_BOOTSTRAP=192.0.2.10:49737 STATE_DIR=/state \
  node session/bench.mjs --frames 120 --paced --switch-at 60 --output replay.json
node --test session/*.test.mjs
```

The benchmark starts a new target renderer, issues the fixed script, and then
starts a separate local full renderer and replays the exact same inputs. Its
verification compares every completed frame's indices and palette byte for
byte and reports ordered SHA-256 digests. Rendering, frame composition, and
response observation are measured; setup, teardown, hashing and reference
replay are not. Up to 4,096 frames are retained for the untimed comparison.
The CLI exits nonzero for failed execution or any divergence.

Unpaced mode has one outstanding frame; paced mode issues at 35 Hz on an
absolute controller-clock schedule with up to 16 outstanding frames (`WINDOW = 16` in `session/bench.mjs`). A
100 ms deadline starts at each scheduled issue time. Late complete frames
still count toward throughput and verification; the report separates them
from expired incomplete frames and those aborted before their deadline. The
run fails rather than dropping input when the pipeline is full, a frame hits
the 2 s response watchdog, or the requested spare switch is unavailable.
`--switch-at` names the first frame expected from the spare, not a warm-up
length. Controller issue-to-complete latency and per-tile response/skew are
reported separately from throughput and schedule lateness. Tile response
includes transport, queuing and rendering; it is **not** link RTT or one-way
network delay.

## Quorum-backed input log (3 voters)

The input log can survive controller loss. Three voter processes store each tic in SQLite WAL (`node:sqlite`, which requires Node 22.13+), and a tic is committed once a majority (2 of 3) accepts it.

- `session/quorum.mjs`: the voter servers (loopback-only HTTP, `node:sqlite` WAL, no other dependencies) and the quorum client. Every write carries an epoch, and voters reject stale epochs, so an old controller gets `StaleEpochError` instead of corrupting the log.
- `session/quorum-controller.mjs`: the controller process. It writes each tic to the quorum before the render worker sees it. A takeover fences the quorum with a new epoch and replays the committed log, so inputs are neither lost nor reordered.
- `test/quorum-failover.test.mjs`: the failover tests (`node --test test/quorum-failover.test.mjs`).
- `scripts/bench-quorum-failover.mjs`: a reproducible failover benchmark (`node scripts/bench-quorum-failover.mjs [--reps N] [--frames N] [--kill-at N] [--output PATH]`). Each rep kills controller #1's process group (controller #1 and its `doom-worker` child) plus voter 0, takes over at epoch 2, checks every frame's SHA-256 against an uninterrupted local engine, and also runs a 4-player 26 B/tic burst with an `MSIM` replay check.

This runs as separate OS processes on one host. It does not model network partitions or multi-host failover.
