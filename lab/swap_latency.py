#!/usr/bin/env python3
"""Live near/far race route reversal for a running `lab/matrix.py` project.

Swaps the simulated one-way delays of two same-role race workers (one near, +1 ms,
one far, +50 ms) while both keep streaming: no restarts, no new containers, no
published ports. Only `docker exec` of the existing `lab/shape.sh` runs inside the
project's own containers.

  python3 lab/swap_latency.py --project doomlab-matrix-<16 hex> \
      --near <role>-d1-r<N> --far <role>-d50-r<M> [--dry-run | --restore]

Safety model:
- The project must be a `doomlab-matrix-<16 hex>` Compose project in the caller's
  Docker context, found through the `com.docker.compose.project` label.
- Its Compose config file (label `com.docker.compose.project.config_files`) must be a
  regular file under the OS temp directory (tempfile.gettempdir(), e.g. macOS
  /var/folders/...) or /tmp, parse as JSON, and describe the current matrix topology:
  bootstrap, driver, matrix-config and w-<worker> services with NET_ADMIN and LAB_ADDR.
- Worker ids are checked against the strict `<role>-d<delay>-r<replica>` grammar and
  against the Compose services. Delays are taken from the validated config, not from
  the command line; the only accepted pairing is near = +1 ms and far = +50 ms.
- Shaping pairs are built from validated IPv4 addresses and integer delays. Commands
  are argv lists, never shell strings.
- `--restore` reapplies the baseline delays recorded in the generated config.
"""

import argparse
import ipaddress
import json
import os
import re
import subprocess
import sys
import tempfile

PROJECT_RE = re.compile(r"^doomlab-matrix-[0-9a-f]{16}$")
WORKER_RE = re.compile(r"^(?P<role>[a-z][a-z0-9-]{0,31})-d(?P<delay>[0-9]{1,3})-r(?P<replica>[0-9]{1,3})$")
NEAR_DELAY = 1
FAR_DELAY = 50
REQUIRED_SERVICES = ("bootstrap", "driver", "matrix-config")
CONFIG_NAME = "compose.json"
WORKER_SERVICE_PREFIX = "w-"
LABEL_PROJECT = "com.docker.compose.project"
LABEL_SERVICE = "com.docker.compose.service"
LABEL_CONFIG = "com.docker.compose.project.config_files"


class SwapError(Exception):
    pass


def run_docker(args, runner=subprocess.run):
    """Run docker with an argv list (no shell). Returns stdout text."""
    result = runner(["docker", *args], capture_output=True, text=True, check=False, timeout=60)
    if result.returncode != 0:
        raise SwapError(f"docker {args[0]} failed: {result.stderr.strip()[:300]}")
    return result.stdout


def validate_project(project):
    if not isinstance(project, str) or not PROJECT_RE.fullmatch(project):
        raise SwapError("project must look like doomlab-matrix-<16 lowercase hex>")
    return project


def parse_worker(wid):
    if not isinstance(wid, str):
        raise SwapError("worker id must be a string")
    match = WORKER_RE.fullmatch(wid)
    if not match:
        raise SwapError(f"worker id {wid!r} does not match <role>-d<delay>-r<replica>")
    return match.group("role"), int(match.group("delay")), int(match.group("replica"))


def discover_containers(project, runner=subprocess.run):
    """Map Compose service name -> container id for the labelled project only."""
    out = run_docker(["ps", "--no-trunc", "--filter", f"label={LABEL_PROJECT}={project}",
                      "--format", "{{.ID}}\t{{.Label \"" + LABEL_SERVICE + "\"}}"], runner)
    services = {}
    for line in out.splitlines():
        if not line.strip():
            continue
        cid, _, service = line.partition("\t")
        if service:
            services[service] = cid
    return services


def allowed_config_roots():
    """Resolved temp roots: the current tempfile directory (macOS /var/folders) and /tmp."""
    roots = {os.path.realpath(tempfile.gettempdir()), os.path.realpath("/tmp")}
    return tuple(root.rstrip(os.sep) + os.sep for root in roots)


def validate_config_path(project, label):
    """The config must be <tmp>/<project>-XXXX/compose.json, a regular file."""
    path = os.path.realpath(label.split(",")[0])
    parent, basename = os.path.split(path)
    if basename != CONFIG_NAME:
        raise SwapError("Compose config must be named compose.json")
    if not os.path.basename(parent).startswith(project + "-"):
        raise SwapError("Compose config parent must be the generated project directory")
    if not path.startswith(allowed_config_roots()):
        raise SwapError("Compose config must live under the temp directory or /tmp")
    if not os.path.isfile(path):
        raise SwapError("Compose config file not found")
    return path


def load_config(project, containers, runner=subprocess.run):
    """Read the generated Compose JSON from the project's config-file label."""
    any_id = next(iter(containers.values()), None)
    if any_id is None:
        raise SwapError("project has no running containers")
    label = run_docker(["inspect", "--format",
                        "{{index .Config.Labels \"" + LABEL_CONFIG + "\"}}", any_id], runner).strip()
    if not label:
        raise SwapError("project has no config_files label")
    path = validate_config_path(project, label)
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def shape_pairs(command):
    """Extract validated (address, delay) pairs from a `sh lab/shape.sh ... --` command."""
    if command[:2] != ["sh", "lab/shape.sh"] or "--" not in command:
        raise SwapError("unexpected service command shape")
    args = command[2:command.index("--")]
    if len(args) % 2:
        raise SwapError("malformed shaping pairs")
    pairs = []
    for address, delay in zip(args[::2], args[1::2]):
        ipaddress.IPv4Address(address)
        if not delay.isdigit() or int(delay) < 1:
            raise SwapError(f"invalid delay {delay!r}")
        pairs.append((str(ipaddress.IPv4Address(address)), int(delay)))
    return pairs


def require_shaped(name, svc):
    """A shaped container needs NET_ADMIN and LAB_ADDR to be reshaped live."""
    env = svc.get("environment", {})
    if "NET_ADMIN" not in svc.get("cap_add", []) or "LAB_ADDR" not in env:
        raise SwapError(f"{name}: needs NET_ADMIN and LAB_ADDR")


def validate_topology(config, selected):
    """Check the matrix topology: required services, and NET_ADMIN/LAB_ADDR only for the
    driver and the selected race workers (zero-delay workers are not shaped and are skipped).
    Returns {worker_id: service} for the selected worker ids."""
    services = config.get("services", {})
    for name in REQUIRED_SERVICES:
        if name not in services:
            raise SwapError(f"config lacks required service {name}")
    require_shaped("driver", services["driver"])
    workers = {}
    for wid in selected:
        name = WORKER_SERVICE_PREFIX + wid
        if name not in services:
            raise SwapError(f"unknown worker {wid}")
        require_shaped(name, services[name])
        workers[wid] = services[name]
    return workers


def plan_swap(config, near, far, *, restore=False):
    """Return {service: [(address, delay), ...]} changes for the two workers and driver."""
    near_role, near_delay, _ = parse_worker(near)
    far_role, far_delay, _ = parse_worker(far)
    if near == far:
        raise SwapError("near and far must be different workers")
    if near_role != far_role:
        raise SwapError("race workers must share a role")
    if (near_delay, far_delay) != (NEAR_DELAY, FAR_DELAY):
        raise SwapError("near must be +1 ms and far +50 ms")
    workers = validate_topology(config, (near, far))

    driver_pairs = shape_pairs(config["services"]["driver"].get("command", []))
    near_addr = workers[near]["environment"]["LAB_ADDR"]
    far_addr = workers[far]["environment"]["LAB_ADDR"]
    driver_map = dict(driver_pairs)
    if near_addr not in driver_map or far_addr not in driver_map:
        raise SwapError("driver egress lacks an entry for a race worker")

    # Forward race: the near worker's route becomes far and vice versa. Restore
    # keeps the recorded baseline (near +1, far +50).
    target_near, target_far = (NEAR_DELAY, FAR_DELAY) if restore else (FAR_DELAY, NEAR_DELAY)
    new_driver = []
    for addr, delay in driver_pairs:
        if addr == near_addr:
            delay = target_near
        elif addr == far_addr:
            delay = target_far
        new_driver.append((addr, delay))

    driver_ip = config["services"]["driver"]["environment"]["LAB_ADDR"]
    return {"driver": new_driver,
            WORKER_SERVICE_PREFIX + near: [(driver_ip, target_near)],
            WORKER_SERVICE_PREFIX + far: [(driver_ip, target_far)]}


def shape_command(pairs):
    """argv to reapply shaping in a running container (idempotent `tc ... replace`)."""
    flat = []
    for addr, delay in pairs:
        flat.extend([addr, str(delay)])
    return ["sh", "lab/shape.sh", *flat, "--", "true"]


def apply_plan(containers, changes, runner=subprocess.run, dry_run=False):
    actions = []
    for service, pairs in changes.items():
        if service not in containers:
            raise SwapError(f"container for {service} not running")
        argv = ["exec", containers[service], *shape_command(pairs)]
        actions.append((service, argv))
    if dry_run:
        return actions
    for service, argv in actions:
        run_docker(argv, runner)
    return actions


def parse(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--project", required=True, help="doomlab-matrix-<16 hex> Compose project")
    parser.add_argument("--near", required=True, help="near worker id, +1 ms, e.g. left-d1-r1")
    parser.add_argument("--far", required=True, help="far worker id, +50 ms, same role")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--dry-run", action="store_true", help="print docker exec plan, change nothing")
    group.add_argument("--restore", action="store_true", help="reapply baseline delays from the config")
    return parser.parse_args(argv)


def main(argv=None, runner=subprocess.run):
    args = parse(argv)
    try:
        project = validate_project(args.project)
        containers = discover_containers(project, runner)
        config = load_config(project, containers, runner)
        changes = plan_swap(config, args.near, args.far, restore=args.restore)
        actions = apply_plan(containers, changes, runner, dry_run=args.dry_run)
    except (SwapError, ValueError, OSError, subprocess.SubprocessError) as exc:
        print(f"swap_latency: {exc}", file=sys.stderr)
        return 1
    for service, argv_out in actions:
        print(("DRY-RUN " if args.dry_run else "") + service + ": docker " + " ".join(argv_out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
