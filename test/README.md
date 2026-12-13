# Native end-to-end tests

```sh
node --test test/integration.test.mjs
```

This runs a stand-in test of the supervisor (ephemeral UDP port, readiness, bounded logs, timeout, and child cleanup). The real scenarios are skipped unless opted in.

On Linux or macOS with Node.js 22+, install the project dependencies (`npm ci`), build the native worker and prepare the pinned IWAD (`engine/build.sh`), then run from the project root:

```sh
DOOM_INTEGRATION=1 node --test test/integration.test.mjs
```

Use `DOOM_ENGINE` and `DOOM_WAD` to override the default `build/doom-worker` and `build/freedoom1.wad`. No Docker, browser executable or public DHT bootstrap is needed. Use Node's `--test-name-pattern='viewer'` to run only the viewer scenario.

- **Session:** one private loopback bootstrap, distinct real worker CLIs for full/left/right/spare, and a native local full reference. Compares every frame's ID, indexed pixels and RGB palette against the reference under the same ordered movement. The recovery test cuts over with a primary tic in flight, then suspends the old right worker briefly to ensure the warm spare supplies new frames without restart. It also checks that the spare can't stall the primary before the switch.
- **Viewer:** a real loopback HTTP/WebSocket server on an OS-assigned port and a native local renderer. A headless client sends the same key-mask messages and paint acknowledgements as the browser. At matching tics, frames must initially agree with an independent idle native run and then differ when keys are pressed; it also checks increasing IDs, returned frame latency, and continued presentation after key release. This is not a DOM/UI or button-to-photon benchmark.

Each scenario has a deadline and kills its process groups on teardown. Failures include bounded stdout/stderr tails. UDP bootstrap readiness uses an ephemeral port selected by the OS, then handed off to the bootstrap CLI, which has no socket handoff or port announcement API.

## Test files

| File | What it covers | How to run |
| --- | --- | --- |
| `test/integration.test.mjs` | Supervisor stand-in; real session and viewer scenarios | `node --test test/integration.test.mjs` (real scenarios need `DOOM_INTEGRATION=1`) |
| `test/quorum-failover.test.mjs` | 3-voter SQLite quorum: epoch fencing, controller takeover, replay | Included in the default `node --test` run |
| `test/menu.integration.test.mjs` | Live Setup menu acceptance against a running `view --menu` | Opt-in: `DOOM_MENU_URL=http://127.0.0.1:<port> node --test test/menu.integration.test.mjs` (see `lab/README.md`) |
| `test/fleet.integration.test.mjs` | Fleet matrix cells against a running matrix viewer | Opt-in: `DOOM_MATRIX_URL=http://127.0.0.1:<port> node --test test/fleet.integration.test.mjs` |
| `test/fleet-native.integration.test.mjs` | Native fleet convergence: full, split, 3-way tiles, race-tiles/adaptive growth | Opt-in: `DOOM_FLEET_NATIVE=1 node --test test/fleet-native.integration.test.mjs` |
| `test/start.test.sh` | `start.sh` behavior with stubbed Docker and Colima | `bash test/start.test.sh` |

Helpers: `test/native-harness.mjs` (process supervision and bootstrap handoff), `test/native-session-runner.mjs` and `test/native-viewer-runner.mjs` (child runners), and `test/fleet-matrix.mjs` (matrix fixtures).
