#!/usr/bin/env python3
"""Launch an isolated Compose benchmark or viewer; --dry-run needs no Docker."""

import argparse
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import signal
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
MODES = dict(local=(), full=("full",), split=("left", "right"),
             recovery=("left", "right", "spare"))
DELAYS = {"local": 0, "building": 1, "same-region": 8, "cross-region": 50}
OFFSETS = dict(bootstrap=2, driver=3, full=4, left=5, right=6, spare=7)
DHT_PORT = 49737
VIEWER_PORT = 8080

# Fixed menu presets (id, mode, profile). Remote presets each get their own
# workers and state directory, so every destination keeps one fixed delay.
MENU_PRESETS = (
    ("local", "local", "local"),
    ("building-full", "full", "building"),
    ("region-full", "full", "same-region"),
    ("region-split", "split", "same-region"),
    ("cross-split", "split", "cross-region"),
    ("cross-recovery", "recovery", "cross-region"),
)
MENU_DEFAULT = "local"
MENU_WORKER_OFFSET = 8  # first address after the fixed bootstrap/driver/role addresses
MAX_SETUPS = 16
SETUP_ID = re.compile(r"^[a-z][a-z0-9-]{0,39}$")


def rtt(profile):
    return 2 * DELAYS[profile]


MENU_LABELS = {
    "local": "Local: one engine, no added link delay",
    "building-full": f"Building: whole frame, +{rtt('building')} ms RTT",
    "region-full": f"Region: whole frame, +{rtt('same-region')} ms RTT",
    "region-split": f"Region: split halves, +{rtt('same-region')} ms RTT",
    "cross-split": (f"Cross-region: split, left +{rtt('building')} ms / "
                    f"right +{rtt('cross-region')} ms RTT"),
    "cross-recovery": (f"Cross-region recovery: left and warm spare +{rtt('building')} ms / "
                       f"right +{rtt('cross-region')} ms RTT"),
}


def leg_delay(profile, mode, worker):
    delay = DELAYS[profile]
    if mode == "recovery" and worker != "right":
        return 1 if delay > 1 else 0
    if mode == "split" and profile == "cross-region" and worker == "left":
        return DELAYS["building"]
    return delay


def health(command, *, shell=False):
    return {
        "test": ["CMD-SHELL" if shell else "CMD", *command],
        "interval": "1s", "timeout": "2s", "retries": 60,
    }


def add_service(services, image, name, address, command, *, env=None, shape=()):
    config = {
        "image": image, "init": True, "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"],
        "networks": {"data": {"ipv4_address": address}},
        "environment": env or {}, "command": command,
    }
    if shape:
        config["environment"]["LAB_ADDR"] = address
        config["cap_add"] = ["NET_ADMIN"]
        config["command"] = ["sh", "lab/shape.sh", *shape, "--", *command]
    services[name] = config
    return config


def viewer_health():
    return health(["node", "-e",
                   f"const s = require('node:net').connect({VIEWER_PORT}, '127.0.0.1');"
                   "s.on('connect', () => s.end()).on('error', () => process.exit(1))"])


def add_viewer(services, compose, image, driver_address, port):
    compose["networks"]["publish"] = {}
    services["viewer"] = {
        "image": image, "init": True, "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"],
        "sysctls": {"net.ipv4.ip_forward": "0"},
        "command": ["node", "lab/front.mjs", driver_address, str(VIEWER_PORT)],
        "networks": {"data": {}, "publish": {}},
        "depends_on": {"driver": {"condition": "service_healthy"}}, "healthcheck": viewer_health(),
        "ports": [f"127.0.0.1:{port}:{VIEWER_PORT}"],
    }


def plan(args, project, subnet):
    image = args.image or f"{project}:run"
    addresses = {name: str(subnet[offset]) for name, offset in OFFSETS.items()}
    bootstrap = f"{addresses['bootstrap']}:{DHT_PORT}"
    workers = MODES[args.mode]
    services = {}
    links = {}
    compose = {
        "services": services,
        "networks": {"data": {"internal": True, "ipam": {"config": [{"subnet": str(subnet)}]}}},
    }

    def service(name, command, *, env=None, shape=()):
        return add_service(services, image, name, addresses[name], command, env=env, shape=shape)

    def after(*names):
        return {name: {"condition": "service_healthy"} for name in names}

    def shaped(destination, delay):
        return [addresses[destination], str(delay)] if delay else []

    driver_env = {"MODE": args.mode, "STATE_DIR": "/state"}
    driver_shape = []
    if workers:
        compose["volumes"] = {"state": {}}
        service("bootstrap", ["node", "transport/bootstrap.mjs"],
                env={"DHT_PORT": str(DHT_PORT), "DHT_HOST": addresses["bootstrap"]})["healthcheck"] = health(
                    [f"ss -H -uln 'sport = :{DHT_PORT}' | grep -q ."], shell=True)
        dht_env = {"DHT_BOOTSTRAP": bootstrap, "DHT_PRIVATE_LAN": "1"}
        driver_env.update(dht_env)
        for name in workers:
            role = "right" if name == "spare" else name
            ready_file = f"/state/{name}.key"
            delay = leg_delay(args.profile, args.mode, name)
            worker = service(name, ["node", "transport/worker.mjs"],
                             env={**dht_env, "ROLE": role, "READY_FILE": ready_file},
                             shape=shaped("driver", delay))
            worker.update(volumes=["state:/state"], depends_on=after("bootstrap"),
                          healthcheck=health(["test", "-s", ready_file]))
            driver_shape.extend(shaped(name, delay))
            links[name] = {"role": role, "address": addresses[name], "eachWayMs": delay,
                           "addedRttMs": 2 * delay}

    bench = None
    if args.action == "bench":
        driver_env["LAB_READY"] = "/tmp/doomlab-driver-ready"
        driver = service("driver", ["sleep", "infinity"], env=driver_env, shape=driver_shape)
        if not driver_shape:  # also signal readiness when shaping is a no-op
            driver["command"] = ["sh", "lab/shape.sh", "--", *driver["command"]]
        driver["healthcheck"] = health(["test", "-e", driver_env["LAB_READY"]])
        if workers:
            # Used only for supplemental ICMP probes; shaping is a separate capability.
            driver.setdefault("cap_add", []).append("NET_RAW")
        bench = ["node", "session/bench.mjs", "--frames", str(args.frames or 120)]
        if args.paced:
            bench.append("--paced")
        if args.switch_at is not None:
            bench.extend(["--switch-at", str(args.switch_at)])
    else:
        driver_env.update(HOST="0.0.0.0", PORT=str(VIEWER_PORT))
        driver = service("driver", ["node", "app/server.mjs"], env=driver_env, shape=driver_shape)
        driver["healthcheck"] = viewer_health()
        add_viewer(services, compose, image, addresses["driver"], args.port)
    if workers:
        driver.update(volumes=["state:/state:ro"], depends_on=after(*workers))
    return {"project": project, "image": image, "mode": args.mode, "profile": args.profile,
            "links": links, "compose": compose, "benchmarkCommand": bench}


def setups_manifest():
    """The server-only DOOM_SETUPS manifest (ids, labels, modes, state directories)."""
    presets = []
    for preset_id, mode, _ in MENU_PRESETS:
        entry = {"id": preset_id, "label": MENU_LABELS[preset_id], "mode": mode}
        if mode != "local":
            entry["stateDir"] = f"/state/{preset_id}"
        presets.append(entry)
    return {"defaultId": MENU_DEFAULT, "presets": presets}


def validate_setups(manifest):
    """Mirror of the server's one-time validation; raises ValueError."""
    presets = manifest.get("presets")
    if not isinstance(presets, list) or not 1 <= len(presets) <= MAX_SETUPS:
        raise ValueError(f"presets must be a list of 1..{MAX_SETUPS} entries")
    ids = []
    for preset in presets:
        preset_id = preset.get("id")
        if not isinstance(preset_id, str) or not SETUP_ID.match(preset_id):
            raise ValueError(f"invalid setup id {preset_id!r}")
        if preset_id in ids:
            raise ValueError(f"duplicate setup id {preset_id!r}")
        ids.append(preset_id)
        label = preset.get("label")
        if not isinstance(label, str) or not label.strip() or len(label) > 120:
            raise ValueError(f"setup {preset_id}: label must be 1..120 characters")
        if preset.get("mode") not in MODES:
            raise ValueError(f"setup {preset_id}: unknown mode {preset.get('mode')!r}")
        state_dir = preset.get("stateDir")
        if state_dir is not None and (not isinstance(state_dir, str) or not state_dir.startswith("/")):
            raise ValueError(f"setup {preset_id}: stateDir must be an absolute path")
        if preset["mode"] != "local" and state_dir is None:
            raise ValueError(f"setup {preset_id}: remote mode needs stateDir")
    if manifest.get("defaultId") not in ids:
        raise ValueError("defaultId must name a configured setup")
    return manifest


def plan_menu(args, project, subnet):
    """One Compose project serving every fixed preset; remote presets get private workers."""
    image = args.image or f"{project}:run"
    manifest = validate_setups(setups_manifest())
    addresses = {name: str(subnet[offset]) for name, offset in OFFSETS.items()}
    bootstrap = f"{addresses['bootstrap']}:{DHT_PORT}"
    dht_env = {"DHT_BOOTSTRAP": bootstrap, "DHT_PRIVATE_LAN": "1"}
    services = {}
    compose = {
        "services": services,
        "networks": {"data": {"internal": True, "ipam": {"config": [{"subnet": str(subnet)}]}}},
        "volumes": {"state": {}},
    }
    add_service(services, image, "bootstrap", addresses["bootstrap"], ["node", "transport/bootstrap.mjs"],
                env={"DHT_PORT": str(DHT_PORT), "DHT_HOST": addresses["bootstrap"]})["healthcheck"] = health(
                    [f"ss -H -uln 'sport = :{DHT_PORT}' | grep -q ."], shell=True)
    driver_shape = []
    workers = []
    presets = {}
    next_offset = MENU_WORKER_OFFSET
    for preset_id, mode, profile in MENU_PRESETS:
        presets[preset_id] = {"mode": mode, "profile": profile, "links": {}}
        if mode == "local":
            continue
        for name in MODES[mode]:
            role = "right" if name == "spare" else name
            address = str(subnet[next_offset])
            next_offset += 1
            service_name = f"{preset_id}-{name}"
            ready_file = f"/state/{preset_id}/{name}.key"
            delay = leg_delay(profile, mode, name)
            shape = [addresses["driver"], str(delay)] if delay else []
            worker = add_service(services, image, service_name, address, ["node", "transport/worker.mjs"],
                                 env={**dht_env, "ROLE": role, "READY_FILE": ready_file}, shape=shape)
            worker.update(volumes=["state:/state"],
                          depends_on={"bootstrap": {"condition": "service_healthy"}},
                          healthcheck=health(["test", "-s", ready_file]))
            workers.append(service_name)
            if delay:
                driver_shape.extend([address, str(delay)])
            presets[preset_id]["links"][name] = {
                "role": role, "address": address, "eachWayMs": delay, "addedRttMs": 2 * delay}

    driver_env = {"MODE": manifest["presets"][0]["mode"], "STATE_DIR": "/state",
                  "DOOM_SETUPS": json.dumps(manifest, separators=(",", ":")),
                  "HOST": "0.0.0.0", "PORT": str(VIEWER_PORT), **dht_env}
    driver = add_service(services, image, "driver", addresses["driver"], ["node", "app/server.mjs"],
                         env=driver_env, shape=driver_shape)
    driver["healthcheck"] = viewer_health()
    driver.update(volumes=["state:/state:ro"],
                  depends_on={name: {"condition": "service_healthy"} for name in workers})
    add_viewer(services, compose, image, addresses["driver"], args.port)
    return {"project": project, "image": image, "mode": "menu", "profile": None,
            "defaultId": MENU_DEFAULT, "setups": manifest, "presets": presets,
            "links": {}, "compose": compose, "benchmarkCommand": None}


def command(argv, *, capture=False, check=True, timeout=None):
    # Explicitly terminate the local child on SIGTERM/KeyboardInterrupt even
    # when only the Python parent received the signal. Compose down handles the
    # containers, including a driver exec that outlives that child.
    with subprocess.Popen(argv, cwd=ROOT, stdin=subprocess.DEVNULL, text=True,
                          stdout=subprocess.PIPE if capture else sys.stderr) as child:
        try:
            out, _ = child.communicate(timeout=timeout)
        except (KeyboardInterrupt, subprocess.TimeoutExpired):
            child.terminate()
            try:
                child.communicate(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.communicate()
            raise
        if check and child.returncode:
            raise subprocess.CalledProcessError(child.returncode, argv, output=out)
        return child.returncode, out


def open_browser(url, *, system=None, environ=None):
    """Best-effort, non-blocking open of a graphical browser; never a text browser.

    macOS uses `open`; Linux uses `xdg-open` only when a display is advertised, so
    headless or SSH sessions skip it (text browsers such as lynx are never chosen).
    The opener is a short-lived detached child that is not waited for.
    """
    env = os.environ if environ is None else environ
    system = sys.platform if system is None else system
    if system == "darwin":
        argv = ["open", url]
    elif system.startswith("linux") and (env.get("DISPLAY") or env.get("WAYLAND_DISPLAY")):
        argv = ["xdg-open", url]
    else:
        return False
    try:
        subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True)
    except OSError:
        return False
    return True


def launch(args, configuration):
    project = configuration["project"]
    image = configuration["image"]
    with tempfile.TemporaryDirectory(prefix=f"{project}-") as scratch:
        compose_file = Path(scratch) / "compose.json"
        compose_file.write_text(json.dumps(configuration["compose"]))
        compose = ["docker", "compose", "--project-name", project, "-f", str(compose_file)]
        built = False
        started = False
        completed = False
        try:
            command(["docker", "info", "--format", "{{.ServerVersion}}"], capture=True, timeout=15)
            if not args.image:
                command(["docker", "build", "--tag", image, "."])
                built = True
            started = True
            command([*compose, "up", "--detach", "--wait", "--wait-timeout",
                     str(configuration.get("waitTimeout", 90)), "--no-build", "--pull", "never"])
            if args.action == "view":
                url = f"http://127.0.0.1:{args.port}/"
                if args.menu:
                    label = configuration.get("label", f"setup menu, default {configuration['defaultId']}")
                else:
                    label = f"{args.mode}, {args.profile}"
                print(f"Viewer: {url} ({label}); Ctrl-C stops the lab", flush=True)
                if args.open and not open_browser(url):
                    print("Browser not opened: no graphical session; open the URL above manually",
                          file=sys.stderr, flush=True)
                command([*compose, "wait", "driver"])
                completed = True
                return 0

            exec_driver = [*compose, "exec", "-T", "driver"]
            links = configuration["links"]
            measurements = {}
            if links:
                _, output = command([*exec_driver, "node", "lab/probe.mjs", json.dumps(links)], capture=True)
                measurements = json.loads(output)
            status, output = command([*exec_driver, *configuration["benchmarkCommand"]], capture=True, check=False)
            if status and not output.strip():
                return status
            try:
                report = json.loads(output)
            except ValueError:
                print(output, end="", file=sys.stderr)
                raise
            report["network"] = {
                "profile": args.profile, "simulated": True, "links": links,
                "measurements": measurements,
            }
            text = json.dumps(report, indent=2) + "\n"
            if args.output:
                args.output.write_text(text)
                print(f"Report: {args.output}", file=sys.stderr)
            else:
                print(text, end="")
            completed = status == 0
            return status
        finally:
            # No global prune, Docker context switch, or deletion of pre-existing images.
            try:
                if started:
                    try:
                        if not completed:
                            command([*compose, "logs", "--no-color", "--tail", "40"], check=False, timeout=10)
                    finally:
                        command([*compose, "down", "--volumes", "--remove-orphans", "--timeout", "3"], timeout=30)
            finally:
                if built:
                    command(["docker", "image", "rm", image], timeout=30)


def bounded(text):
    number = int(text)
    if not 1 <= number <= 2**31 - 1:
        raise argparse.ArgumentTypeError("expected an integer in [1, 2147483647]")
    return number


def isolated_subnet(text):
    try:
        network = ipaddress.IPv4Network(text)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(str(exc)) from exc
    if network.prefixlen != 24 or not network.subnet_of(ipaddress.IPv4Network("172.16.0.0/12")):
        raise argparse.ArgumentTypeError("expected a private 172.16.0.0/12 subnet with a /24 prefix")
    return network


def parse(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("bench", "view"), nargs="?", default="bench")
    parser.add_argument("--mode", choices=MODES, default=None, help="single setup mode (default split)")
    parser.add_argument("--profile", choices=DELAYS, default=None, help="single setup profile (default local)")
    parser.add_argument("--menu", action="store_true",
                        help="view only: serve every fixed setup; browser picks one (default local)")
    parser.add_argument("--open", action="store_true", help="view only: best-effort browser open after healthy launch")
    parser.add_argument("--frames", type=bounded, help="benchmark frames (default 120)")
    parser.add_argument("--paced", action="store_true", help="run at Doom tic cadence")
    parser.add_argument("--switch-at", type=bounded, help="recovery benchmark cutover tic")
    parser.add_argument("--output", type=Path, help="write benchmark JSON to this host file instead of stdout")
    parser.add_argument("--port", type=bounded, help="viewer host loopback port (default 8080)")
    parser.add_argument("--subnet", type=isolated_subnet, help="override the automatically chosen data network /24")
    parser.add_argument("--image", help="reuse an existing local image; skip build and leave image intact")
    parser.add_argument("--dry-run", action="store_true", help="print plan and Compose JSON without contacting Docker")
    args = parser.parse_args(argv)
    if args.port is not None and (args.action != "view" or args.port > 65535):
        parser.error("--port applies only to view and must be 1..65535")
    if args.menu and args.action != "view":
        parser.error("--menu applies only to view")
    if args.open and args.action != "view":
        parser.error("--open applies only to view")
    if args.menu and (args.mode is not None or args.profile is not None):
        parser.error("--menu selects its own setups; do not combine it with --mode or --profile")
    if args.action == "view" and (args.frames is not None or args.paced or args.switch_at or args.output):
        parser.error("--frames, --paced, --switch-at and --output apply only to bench")
    if args.frames is not None and args.frames > 4096:
        parser.error("--frames must be 1..4096")
    if args.switch_at is not None and (args.mode != "recovery" or not 2 <= args.switch_at <= (args.frames or 120)):
        parser.error("--switch-at requires recovery mode and a tic from 2 through the frame count")
    if not args.menu:
        args.mode = args.mode or "split"
        args.profile = args.profile or "local"
    args.port = args.port or VIEWER_PORT
    return args


def interrupt(*_):
    raise KeyboardInterrupt


def main():
    args = parse()
    project = f"doomlab-{secrets.token_hex(8)}"
    subnet = args.subnet or isolated_subnet(f"172.{28 + secrets.randbelow(3)}.{128 + secrets.randbelow(126)}.0/24")
    configuration = plan_menu(args, project, subnet) if args.menu else plan(args, project, subnet)
    if args.dry_run:
        print(json.dumps(configuration, indent=2))
        return 0
    signal.signal(signal.SIGTERM, interrupt)
    try:
        return launch(args, configuration)
    except KeyboardInterrupt:
        return 130
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"doomlab: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
