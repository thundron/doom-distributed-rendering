#!/usr/bin/env python3
"""Simulated placement x strategy matrix: 31 cells over real private HyperDHT workers.

Every remote link is SIMULATED on this one Docker host: symmetric netem gives each
worker's delay on the driver's egress to it and on its own egress to the driver.
That includes the Building row, which would be separate computers in a deployment.
Labels say "SIMULATED"; nothing here is a physical measurement.

  python3 lab/matrix.py [--port N] [--open] [--dry-run] [--image TAG] [--subnet CIDR]

Reuses lab/run.py for the Compose lifecycle, viewer publishing and shaping helpers.
Workers are shared between cells through their (role, one-way delay, replica) key;
race candidates that compete within one cell always have distinct workers.
"""

import argparse
import json
import secrets
import signal
import subprocess
import sys

import run


WIDTH = 320
MAX_LABEL = 80
MAX_PRESETS = 32  # the server's DOOM_SETUPS preset cap
DEFAULT_ID = "local-full"
BOOTSTRAP_OFFSET = 2
DRIVER_OFFSET = 3
WORKER_OFFSET = 8  # first worker address; workers take consecutive addresses
MAX_WORKERS = 200
WAIT_TIMEOUT = 300  # seconds for the 40-service Compose project to become healthy
CONFIG_DIR = "/cfg"
STATE_DIR = "/state"
LABEL = "simulated placement matrix, 31 cells"

# (placement, label, one-way delay in ms, kind). Mixed alternates a near and a far
# one-way delay: near/far per candidate in races, per slot elsewhere (see one_way).
PLACEMENTS = (
    ("local", "Local host", 0, "local"),
    ("container", "Container", 0, "simulated"),
    ("building", "Building", 1, "simulated"),
    ("region", "Region", 8, "simulated"),
    ("remote-region", "Remote region", 50, "simulated"),
    ("mixed", "Mixed", (1, 50), "simulated"),
)
# (strategy, tileCount, candidates per slot): the fleet defaults used by the lab.
STRATEGIES = (
    ("full", 1, 1),
    ("split", 2, 1),
    ("tiles", 3, 1),
    ("race-full", 1, 2),
    ("race-tiles", 2, 2),
    ("adaptive", 2, 2),
)
STRATEGY_TEXT = {
    "full": "whole frame",
    "split": "2 halves",
    "tiles": "3 tiles",
    "race-full": "whole frame, raced x2",
    "race-tiles": "2 halves, raced x2",
    "adaptive": "2 halves, adaptive x2",
}
STRATEGY_NAMES = tuple(name for name, _, _ in STRATEGIES)


def role_for(start, end):
    """Mirror of fleet/layout.mjs roleFor for half-open absolute columns."""
    if start == 0 and end == WIDTH:
        return "full"
    if start == 0 and end == WIDTH // 2:
        return "left"
    if start == WIDTH // 2 and end == WIDTH:
        return "right"
    return f"x{start}-{end}"


def layout(tile_count):
    """Mirror of fleet/layout.mjs layout(): boundaries at floor(i*320/N)."""
    tiles = []
    for slot in range(tile_count):
        x0 = slot * WIDTH // tile_count
        x1 = (slot + 1) * WIDTH // tile_count
        tiles.append({"slot": slot, "x0": x0, "x1": x1, "role": role_for(x0, x1)})
    return tiles


def one_way(delay, slot, index, per_slot):
    """Simulated one-way delay of a candidate. Mixed: race groups get one near and one
    far candidate; otherwise slots alternate near (even) and far (odd)."""
    if not isinstance(delay, tuple):
        return delay
    near, far = delay
    far_pick = index == 1 if per_slot == 2 else slot % 2 == 1
    return far if far_pick else near


def candidates_for(delay, tile_count, per_slot):
    """Ordered candidates of one cell. The replica is the 1-based index among cell
    candidates sharing (role, delay), so competing endpoints never share a worker."""
    seen = {}
    out = []
    for tile in layout(tile_count):
        for index in range(per_slot):
            value = one_way(delay, tile["slot"], index, per_slot)
            key = (tile["role"], value)
            seen[key] = seen.get(key, 0) + 1
            out.append({"slot": tile["slot"], "role": tile["role"], "delay": value,
                        "replica": seen[key]})
    return out


def worker_id(role, delay, replica):
    return f"{role}-d{delay}-r{replica}"


def menu_label(placement, label, delay, strategy):
    text = STRATEGY_TEXT[strategy]
    if placement == "local":
        return f"LOCAL one host: {text}, no added delay"
    if isinstance(delay, tuple):
        near, far = delay
        return f"SIMULATED {label}: {text}, near +{2 * near} / far +{2 * far} ms RTT"
    return f"SIMULATED {label}: {text}, +{2 * delay} ms RTT"


def build_cells():
    cells = []
    for placement, label, delay, kind in PLACEMENTS:
        for strategy, tile_count, per_slot in STRATEGIES:
            if kind == "local" and strategy != "full":
                continue  # the local row is the one-host Full column only
            candidates = []
            for item in candidates_for(delay, tile_count, per_slot):
                wid = worker_id(item["role"], item["delay"], item["replica"])
                if item["delay"]:
                    location = f"simulated {item['delay']} ms each way"
                    text = f"SIMULATED {label}, {item['delay']} ms one way"
                else:
                    location = "local host, no added delay"
                    text = "LOCAL host, no added delay"
                candidates.append({
                    "worker": wid, "slot": item["slot"], "role": item["role"],
                    "delay": item["delay"], "replica": item["replica"],
                    "label": f"{text}, {item['role']} r{item['replica']}",
                    "location": location,
                })
            cell_id = f"{placement}-{strategy}"
            cells.append({
                "id": cell_id, "placement": placement, "strategy": strategy,
                "kind": kind, "tileCount": tile_count, "perSlot": per_slot,
                "menuLabel": menu_label(placement, label, delay, strategy),
                "candidates": candidates,
            })
    return cells


def fleet_config(cell):
    """Fleet spec: {strategy, tileCount, candidates:[{id,label,location,slot,keyFile}]}."""
    return {
        "strategy": cell["strategy"],
        "tileCount": cell["tileCount"],
        "candidates": [{
            "id": c["worker"], "label": c["label"], "location": c["location"],
            "slot": c["slot"], "keyFile": f"{STATE_DIR}/{c['worker']}.key",
        } for c in cell["candidates"]],
    }


def validate_config(cell, config):
    """Exact-shape checks mirroring the fleet spec for this cell; raises ValueError."""
    if config["strategy"] != cell["strategy"] or config["tileCount"] != cell["tileCount"]:
        raise ValueError(f"{cell['id']}: strategy or tileCount mismatch")
    tiles = layout(config["tileCount"])
    per_slot = cell["perSlot"]
    candidates = config["candidates"]
    if len(candidates) != len(tiles) * per_slot:
        raise ValueError(f"{cell['id']}: expected {len(tiles) * per_slot} candidates")
    ids = [c["id"] for c in candidates]
    if len(set(ids)) != len(ids):
        raise ValueError(f"{cell['id']}: duplicate candidate ids")
    for tile in tiles:
        members = [c for c in candidates if c["slot"] == tile["slot"]]
        if len(members) != per_slot:
            raise ValueError(f"{cell['id']}: slot {tile['slot']} has {len(members)} candidates")
        for member in members:
            if not member["keyFile"].startswith(STATE_DIR + "/"):
                raise ValueError(f"{cell['id']}: keyFile must be under {STATE_DIR}")
    return config


def is_local(cell):
    return cell["kind"] == "local"


def preset_for(cell):
    matrix = {"placement": cell["placement"], "strategy": cell["strategy"], "kind": cell["kind"]}
    if is_local(cell):
        # Local reference: one host, no fleet file and no network requirement.
        return {"id": cell["id"], "label": cell["menuLabel"], "mode": "local", "matrix": matrix}
    return {"id": cell["id"], "label": cell["menuLabel"], "mode": "fleet",
            "fleetFile": f"{CONFIG_DIR}/{cell['id']}.json", "matrix": matrix}


def manifest(cells):
    return {"defaultId": DEFAULT_ID, "presets": [preset_for(cell) for cell in cells]}


def validate_manifest(value):
    """Mirror of the server's DOOM_SETUPS checks for matrix presets; raises ValueError."""
    presets = value.get("presets")
    if not isinstance(presets, list) or not 1 <= len(presets) <= MAX_PRESETS:
        raise ValueError(f"presets must be a list of 1..{MAX_PRESETS} entries")
    ids = []
    for preset in presets:
        preset_id = preset.get("id")
        if not isinstance(preset_id, str) or not run.SETUP_ID.match(preset_id):
            raise ValueError(f"invalid setup id {preset_id!r}")
        if preset_id in ids:
            raise ValueError(f"duplicate setup id {preset_id!r}")
        ids.append(preset_id)
        label = preset.get("label")
        if not isinstance(label, str) or not label.strip() or len(label) > MAX_LABEL:
            raise ValueError(f"setup {preset_id}: label must be 1..{MAX_LABEL} characters")
        matrix = preset.get("matrix", {})
        if preset.get("mode") == "local":
            if "fleetFile" in preset or matrix != {"placement": "local", "strategy": "full", "kind": "local"}:
                raise ValueError(f"setup {preset_id}: local preset must be the one-host Full reference")
        elif preset.get("mode") == "fleet":
            fleet_file = preset.get("fleetFile")
            if not isinstance(fleet_file, str) or not fleet_file.startswith("/"):
                raise ValueError(f"setup {preset_id}: fleetFile must be an absolute path")
        else:
            raise ValueError(f"setup {preset_id}: matrix presets use mode local or fleet")
        if matrix.get("strategy") not in STRATEGY_NAMES:
            raise ValueError(f"setup {preset_id}: unknown strategy")
        if matrix.get("placement") not in {p[0] for p in PLACEMENTS}:
            raise ValueError(f"setup {preset_id}: unknown placement")
        if matrix.get("kind") not in {"real", "simulated", "local"}:
            raise ValueError(f"setup {preset_id}: unknown kind")
    if value.get("defaultId") not in ids:
        raise ValueError("defaultId must name a configured setup")
    return value


# Writes the generated fleet files into the shared cfg volume from MATRIX_FILES, a JSON
# object {name: text}. Runs once, before the driver starts; no host bind mounts.
CONFIG_WRITER = (
    "const fs = require('node:fs');"
    "const files = JSON.parse(process.env.MATRIX_FILES);"
    "for (const [name, text] of Object.entries(files)) {"
    " if (!/^[a-z0-9-]+[.]json$/.test(name)) throw new Error('bad config name ' + name);"
    " fs.writeFileSync('" + CONFIG_DIR + "/' + name, text);"
    "}"
)


def plan(args, project, subnet):
    image = args.image or f"{project}:run"
    cells = build_cells()
    setups = validate_manifest(manifest(cells))
    addresses = {"bootstrap": str(subnet[BOOTSTRAP_OFFSET]), "driver": str(subnet[DRIVER_OFFSET])}
    bootstrap = f"{addresses['bootstrap']}:{run.DHT_PORT}"

    workers = {}
    for cell in cells:
        for candidate in cell["candidates"]:
            wid = candidate["worker"]
            if wid not in workers:
                if len(workers) >= MAX_WORKERS:
                    raise ValueError("too many workers for one subnet")
                workers[wid] = {"role": candidate["role"], "delay": candidate["delay"],
                                "replica": candidate["replica"],
                                "address": str(subnet[WORKER_OFFSET + len(workers)])}

    compose = {
        "services": {},
        "networks": {"data": {"internal": True, "ipam": {"config": [{"subnet": str(subnet)}]}}},
        "volumes": {"state": {}, "cfg": {}},
    }
    services = compose["services"]
    dht_env = {"DHT_BOOTSTRAP": bootstrap, "DHT_PRIVATE_LAN": "1"}
    run.add_service(services, image, "bootstrap", addresses["bootstrap"], ["node", "transport/bootstrap.mjs"],
                    env={"DHT_PORT": str(run.DHT_PORT), "DHT_HOST": addresses["bootstrap"]})["healthcheck"] = (
        run.health([f"ss -H -uln 'sport = :{run.DHT_PORT}' | grep -q ."], shell=True))

    driver_shape = []
    worker_names = []
    for wid, info in workers.items():
        service_name = f"w-{wid}"
        worker_names.append(service_name)
        delay = info["delay"]
        ready_file = f"{STATE_DIR}/{wid}.key"
        shape = [addresses["driver"], str(delay)] if delay else []
        worker = run.add_service(services, image, service_name, info["address"],
                                 ["node", "transport/worker.mjs"],
                                 env={**dht_env, "ROLE": info["role"], "READY_FILE": ready_file},
                                 shape=shape)
        worker.update(volumes=["state:/state"],
                      depends_on={"bootstrap": {"condition": "service_healthy"}},
                      healthcheck=run.health(["test", "-s", ready_file]))
        if delay:
            driver_shape.extend([info["address"], str(delay)])

    fleet_cells = [cell for cell in cells if not is_local(cell)]
    fleet_files = {f"{cell['id']}.json": json.dumps(fleet_config(cell), separators=(",", ":"))
                   for cell in fleet_cells}
    for cell in fleet_cells:
        validate_config(cell, json.loads(fleet_files[f"{cell['id']}.json"]))
    services["matrix-config"] = {
        "image": image, "init": True, "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"],
        "network_mode": "none",
        "environment": {"MATRIX_FILES": json.dumps(fleet_files, separators=(",", ":"))},
        "command": ["node", "-e", CONFIG_WRITER],
        "volumes": ["cfg:/cfg"],
    }

    driver_env = {"MODE": "fleet", "STATE_DIR": STATE_DIR,
                  "DOOM_SETUPS": json.dumps(setups, separators=(",", ":")),
                  "HOST": "0.0.0.0", "PORT": str(run.VIEWER_PORT), **dht_env}
    driver = run.add_service(services, image, "driver", addresses["driver"], ["node", "app/server.mjs"],
                             env=driver_env, shape=driver_shape)
    driver["healthcheck"] = run.viewer_health()
    driver.update(volumes=["state:/state:ro", "cfg:/cfg:ro"],
                  depends_on={**{name: {"condition": "service_healthy"} for name in worker_names},
                              "matrix-config": {"condition": "service_completed_successfully"}})
    run.add_viewer(services, compose, image, addresses["driver"], args.port)

    return {"project": project, "image": image, "mode": "matrix", "profile": None,
            "label": LABEL, "defaultId": DEFAULT_ID, "waitTimeout": WAIT_TIMEOUT,
            "setups": setups, "cells": [cell_summary(cell) for cell in cells],
            "workers": workers, "fleetFiles": sorted(fleet_files),
            "links": {}, "compose": compose, "benchmarkCommand": None}


def cell_summary(cell):
    return {"id": cell["id"], "placement": cell["placement"], "strategy": cell["strategy"],
            "kind": cell["kind"], "tileCount": cell["tileCount"],
            "candidates": [c["worker"] for c in cell["candidates"]]}


def parse(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--port", type=run.bounded, default=None,
                        help="viewer host loopback port (default 8080, 1-65535)")
    parser.add_argument("--open", action="store_true", help="best-effort browser open after healthy launch")
    parser.add_argument("--dry-run", action="store_true", help="print plan and Compose JSON without Docker")
    parser.add_argument("--image", help="reuse an existing local image; skip build and leave it intact")
    parser.add_argument("--subnet", type=run.isolated_subnet,
                        help="override the automatically chosen data network /24")
    args = parser.parse_args(argv)
    args.port = args.port or run.VIEWER_PORT
    if args.port > 65535:
        parser.error("--port must be 1..65535")
    return args


def main(argv=None):
    args = parse(argv)
    project = f"doomlab-matrix-{secrets.token_hex(8)}"
    subnet = args.subnet or run.isolated_subnet(
        f"172.{28 + secrets.randbelow(3)}.{128 + secrets.randbelow(126)}.0/24")
    configuration = plan(args, project, subnet)
    if args.dry_run:
        print(json.dumps(configuration, indent=2))
        return 0
    signal.signal(signal.SIGTERM, run.interrupt)
    launch_args = argparse.Namespace(action="view", menu=True, mode=None, profile=None,
                                     port=args.port, open=args.open, image=args.image, output=None)
    try:
        return run.launch(launch_args, configuration)
    except KeyboardInterrupt:
        return 130
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"doomlab matrix: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
