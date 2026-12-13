"""Docker-free checks for the runner's topology and lifecycle boundaries."""

import contextlib
import io
import itertools
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

import run


SUBNET = run.isolated_subnet("172.29.244.0/24")
PROJECT = "doomlab-test"


def configuration(*argv):
    return run.plan(run.parse(argv), PROJECT, SUBNET)


def shape(service):
    argv = service["command"]
    if argv[:2] != ["sh", "lab/shape.sh"]:
        return {}
    end = argv.index("--")
    return {ip: int(delay) for ip, delay in zip(argv[2:end:2], argv[3:end:2])}


class PlanTest(unittest.TestCase):
    def test_all_mode_profile_pairs_route_and_shape_symmetrically(self):
        expected = {
            "local": [[], [], [], []],
            "full": [[0], [1], [8], [50]],
            "split": [[0, 0], [1, 1], [8, 8], [1, 50]],
            "recovery": [[0, 0, 0], [0, 1, 0], [1, 8, 1], [1, 50, 1]],
        }
        for mode, i in itertools.product(run.MODES, range(len(run.DELAYS))):
            profile = list(run.DELAYS)[i]
            with self.subTest(mode=mode, profile=profile):
                plan = configuration("bench", "--mode", mode, "--profile", profile)
                content = plan["compose"]
                self.assertEqual(list(content["networks"]), ["data"])
                self.assertIs(content["networks"]["data"]["internal"], True)
                services = content["services"]
                self.assertEqual(set(services), {"driver", *run.MODES[mode], *(["bootstrap"] if mode != "local" else [])})
                self.assertTrue(all("ports" not in service for service in services.values()))
                links = plan["links"]
                self.assertEqual(list(links), list(run.MODES[mode]))
                self.assertEqual([link["eachWayMs"] for link in links.values()], expected[mode][i])
                driver = services["driver"]
                driver_ip = driver["networks"]["data"]["ipv4_address"]
                self.assertEqual(shape(driver), {link["address"]: link["eachWayMs"] for link in links.values()
                                                 if link["eachWayMs"]})
                self.assertEqual("NET_ADMIN" in driver.get("cap_add", []), bool(shape(driver)))
                if links:
                    bootstrap = services["bootstrap"]["networks"]["data"]["ipv4_address"]
                    self.assertEqual(driver["environment"]["DHT_BOOTSTRAP"], f"{bootstrap}:49737")
                    self.assertEqual(driver["environment"]["DHT_PRIVATE_LAN"], "1")
                    self.assertEqual(driver["volumes"], ["state:/state:ro"])
                for name, link in links.items():
                    worker = services[name]
                    delay = link["eachWayMs"]
                    self.assertEqual(link["addedRttMs"], 2 * delay)
                    self.assertEqual(shape(worker), {driver_ip: delay} if delay else {})
                    self.assertEqual("NET_ADMIN" in worker.get("cap_add", []), bool(delay))
                    self.assertEqual(worker["environment"]["DHT_PRIVATE_LAN"], "1")
                    self.assertEqual(worker["environment"]["ROLE"], "right" if name == "spare" else name)
                    self.assertEqual(worker["environment"]["READY_FILE"], f"/state/{name}.key")

    def test_viewer_only_proxy_can_reach_publish_bridge(self):
        config = configuration("view", "--mode", "recovery", "--profile", "cross-region", "--port", "8123")
        services = config["compose"]["services"]
        viewer = services.pop("viewer")
        self.assertEqual(viewer["ports"], ["127.0.0.1:8123:8080"])
        self.assertEqual(set(viewer["networks"]), {"data", "publish"})
        self.assertTrue(all(set(s["networks"]) == {"data"} for s in services.values()))
        self.assertTrue(all("ports" not in s for s in services.values()))
        self.assertEqual(services["driver"]["environment"]["HOST"], "0.0.0.0")
        self.assertEqual(services["driver"]["command"][-2:], ["node", "app/server.mjs"])
        self.assertIsNone(config["benchmarkCommand"])

    def test_dry_run_needs_no_docker_and_preserves_flags(self):
        output = subprocess.check_output([
            sys.executable, Path(run.__file__), "bench", "--mode", "recovery", "--frames", "9",
            "--paced", "--switch-at", "5", "--dry-run",
        ], env={"PATH": ""}, text=True)
        plan = json.loads(output)
        self.assertEqual(plan["benchmarkCommand"], ["node", "session/bench.mjs", "--frames", "9", "--paced", "--switch-at", "5"])

    def test_invalid_args_fail_before_docker(self):
        for argv in [
            ["--subnet", "10.0.0.0/24"], ["--subnet", "172.30.0.0/16"], ["--port", "8080"],
            ["view", "--paced"], ["--switch-at", "2"], ["--mode", "recovery", "--switch-at", "1"],
            ["--frames", "4097"], ["view", "--port", "65536"],
        ]:
            with self.subTest(argv=argv), contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as exc:
                run.parse(argv)
            self.assertEqual(exc.exception.code, 2)


class LifecycleTest(unittest.TestCase):
    def test_partial_up_failure_only_removes_project_owned_resources(self):
        for extra in [[], ["--image", "reused:tag"]]:
            with self.subTest(extra=extra):
                args = run.parse(["bench", *extra])
                calls = []

                def command(argv, **kwargs):
                    calls.append(argv)
                    if "up" in argv:
                        raise subprocess.CalledProcessError(1, argv)

                with patch.object(run, "command", command), self.assertRaises(subprocess.CalledProcessError):
                    run.launch(args, run.plan(args, PROJECT, SUBNET))
                compose_calls = [c for c in calls if c[:2] == ["docker", "compose"]]
                self.assertEqual([c[6] for c in compose_calls], ["up", "logs", "down"])
                self.assertTrue(all(c[2:4] == ["--project-name", PROJECT] for c in compose_calls))
                self.assertIn("--volumes", compose_calls[-1])
                rm = [c for c in calls if c[:3] == ["docker", "image", "rm"]]
                self.assertEqual(rm, [] if extra else [["docker", "image", "rm", f"{PROJECT}:run"]])


if __name__ == "__main__":
    unittest.main()
