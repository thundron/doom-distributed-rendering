# Playable viewer

`app/` is the single-controller demo and matrix viewer: one browser, one local or private-worker session. Multi-user swarm play is separate: it goes through `swarm/gateway.mjs` and the standalone plain HTML client in `client/`.

Tile geometry and the placement, strategy and kind vocabularies come from `shared/tiles.mjs` via `server.mjs`, which re-exports `PLACEMENTS`, `STRATEGIES` and `KINDS`. The browser files (`protocol.mjs`, `viewer.mjs`) are served without `/shared/`, so they keep their own constants and must not import from `shared/`.

From the repository root with Node 22+, install dependencies (`npm ci`) and prepare the native engine and IWAD (`engine/build.sh`). Start `node app/server.mjs` and open <http://127.0.0.1:8080/>. The game starts when the browser connects. Use **↑/↓ or W/S** to move, **←/→** to turn, **A/D** to strafe, **Space** to fire, and **E** to use. **Mouse look** is an off-by-default toolbar toggle: press it, then click the game view to capture the pointer (pointer lock). Mouse movement turns the view horizontally only, and **Esc** releases the pointer.

- `DOOM_SETUPS` (a JSON manifest, `{"defaultId", "presets": [{"id", "label", "mode", "stateDir"?, "fleetFile"?}]}`) lists the presets served at `/setups.json` for the Setup menu. Absent or blank, one preset is synthesized from `MODE`. `DOOM_MATRIX_FILE` is an alternative path to the same manifest; set one or the other, not both.
- Presets with `mode: fleet` (the simulated placement matrix from `lab/matrix.py`) run a fleet session driven by their `fleetFile`. Other presets use `local`, `full`, `split` or `recovery`.
- `MODE=local` is the default. For `full`, `split` or `recovery`, start the appropriate private workers before opening the viewer, set `DHT_BOOTSTRAP`, and point `STATE_DIR` at the worker key files. Use `DOOM_ENGINE` and `DOOM_WAD` to override native paths.
- `HOST` defaults to `127.0.0.1` and `PORT` to `8080`. Connect via a loopback URL or the explicit `HOST` name/IP used for binding. A wildcard bind still accepts loopback URL hosts (for the published lab port). This is a local, unauthenticated, single-controller process, not a public service.
- In recovery mode, **Use warm spare** requests cutover for subsequent commands. If the shadow has not yet been validated, the viewer shows the rejection and you can retry. In-flight tics keep their original assignments.
- The 35 Hz monotonic clock and ordered command sequence belong to the server. It will disconnect on simulation overload instead of skipping commands. Presentation may omit obsolete output if the browser is slower; the server keeps at most one frame awaiting paint and one newer complete frame. If the browser stops acknowledging frames for two seconds (e.g. background tab), the connection closes. On disconnect the canvas retains its last painted frame; **Reconnect** starts a fresh game.
- The metrics overlay shows the latest painted frame’s source/tic, controller elapsed time to complete frame, individual worker tile arrival times and their absolute skew when split, and actual canvas update rate. These are not end-to-end hardware or browser latency measurements.

Run `node --test app/*.test.mjs` after `npm ci`. Tests use real loopback HTTP/WS with a stand-in session and a separate lightweight browser API harness; no engine, DHT or Docker setup is required for them.
