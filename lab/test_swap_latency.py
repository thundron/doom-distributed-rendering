import argparse
import ipaddress
import json
import os
import tempfile
import unittest
from unittest import mock

import matrix
import swap_latency as sl

PROJECT = "doomlab-matrix-0123456789abcdef"
DRIVER = "172.30.200.3"


def worker(wid, addr, delay):
    svc = {"environment": {"LAB_ADDR": addr, "ROLE": "region"}, "cap_add": ["NET_ADMIN"],
           "command": ["sh", "lab/shape.sh", DRIVER, str(delay), "--", "node", "transport/worker.mjs"]}
    return svc


def make_config(extra_shape=None):
    shape = [("172.30.200.8", 1), ("172.30.200.9", 50), ("172.30.200.10", 8)]
    if extra_shape:
        shape += extra_shape
    flat = []
    for addr, delay in shape:
        flat += [addr, str(delay)]
    services = {
        "bootstrap": {"environment": {"LAB_ADDR": "172.30.200.2"}},
        "matrix-config": {},
        "driver": {"environment": {"LAB_ADDR": DRIVER}, "cap_add": ["NET_ADMIN"],
                   "command": ["sh", "lab/shape.sh", *flat, "--", "node", "app/server.mjs"]},
        "w-region-d1-r0": worker("region-d1-r0", "172.30.200.8", 1),
        "w-region-d50-r0": worker("region-d50-r0", "172.30.200.9", 50),
        "w-region-d8-r0": worker("region-d8-r0", "172.30.200.10", 8),
    }
    return {"services": services}


class FakeRunner:
    def __init__(self):
        self.calls = []

    def __call__(self, argv, **kwargs):
        self.calls.append(argv)
        return mock.Mock(returncode=0, stdout="", stderr="")


class ValidationTests(unittest.TestCase):
    def test_project_must_be_matrix_hex(self):
        for bad in ["doomlab-matrix-XYZ", "doomlab-matrix-0123", "doomlab-matrix-0123456789abcdef;rm",
                    "doomlab-other-0123456789abcdef", ""]:
            with self.assertRaises(sl.SwapError):
                sl.validate_project(bad)
        self.assertEqual(sl.validate_project(PROJECT), PROJECT)

    def test_worker_grammar(self):
        self.assertEqual(sl.parse_worker("region-d1-r0"), ("region", 1, 0))
        for bad in ["region-d1", "region-d1-r0; id", "../x-d1-r0", "Region-d1-r0", "$(x)-d1-r0"]:
            with self.assertRaises(sl.SwapError):
                sl.parse_worker(bad)

    def test_shape_pairs_rejects_injection(self):
        with self.assertRaises(ValueError):
            sl.shape_pairs(["sh", "lab/shape.sh", "172.30.200.8;id", "1", "--", "true"])
        with self.assertRaises(sl.SwapError):
            sl.shape_pairs(["sh", "lab/shape.sh", "172.30.200.8", "x1", "--", "true"])
        with self.assertRaises(sl.SwapError):
            sl.shape_pairs(["sh", "lab/shape.sh", "172.30.200.8", "1", "0", "--", "true"])

    def test_config_must_be_under_tmp(self):
        runner = FakeRunner()
        containers = {"driver": "abc"}
        with mock.patch.object(sl, "run_docker", return_value="/etc/passwd\n"):
            with self.assertRaises(sl.SwapError):
                sl.load_config(PROJECT, containers, runner)


class PlanTests(unittest.TestCase):
    def test_forward_swap_reverses_near_and_far(self):
        changes = sl.plan_swap(make_config(), "region-d1-r0", "region-d50-r0")
        self.assertEqual(changes["w-region-d1-r0"], [(DRIVER, 50)])
        self.assertEqual(changes["w-region-d50-r0"], [(DRIVER, 1)])
        driver = dict(changes["driver"])
        self.assertEqual(driver["172.30.200.8"], 50)
        self.assertEqual(driver["172.30.200.9"], 1)
        # Unrelated worker keeps its baseline delay.
        self.assertEqual(driver["172.30.200.10"], 8)

    def test_restore_returns_baseline(self):
        changes = sl.plan_swap(make_config(), "region-d1-r0", "region-d50-r0", restore=True)
        self.assertEqual(changes["w-region-d1-r0"], [(DRIVER, 1)])
        self.assertEqual(changes["w-region-d50-r0"], [(DRIVER, 50)])

    def test_rejects_cross_role_and_wrong_delays(self):
        config = make_config()
        with self.assertRaises(sl.SwapError):
            sl.plan_swap(config, "region-d1-r0", "other-d50-r0")
        with self.assertRaises(sl.SwapError):
            sl.plan_swap(config, "region-d8-r0", "region-d50-r0")
        with self.assertRaises(sl.SwapError):
            sl.plan_swap(config, "region-d1-r0", "region-d1-r0")

    def test_rejects_unknown_worker(self):
        with self.assertRaises(sl.SwapError):
            sl.plan_swap(make_config(), "region-d1-r9", "region-d50-r0")

    def test_rejects_non_matrix_topology(self):
        config = make_config()
        del config["services"]["matrix-config"]
        with self.assertRaises(sl.SwapError):
            sl.plan_swap(config, "region-d1-r0", "region-d50-r0")


class ExecTests(unittest.TestCase):
    def test_dry_run_makes_no_docker_exec(self):
        runner = FakeRunner()
        changes = sl.plan_swap(make_config(), "region-d1-r0", "region-d50-r0")
        containers = {"driver": "d1", "w-region-d1-r0": "w1", "w-region-d50-r0": "w2"}
        actions = sl.apply_plan(containers, changes, runner, dry_run=True)
        self.assertEqual(runner.calls, [])
        self.assertEqual(len(actions), 3)

    def test_apply_uses_argv_exec_without_shell(self):
        runner = FakeRunner()
        changes = sl.plan_swap(make_config(), "region-d1-r0", "region-d50-r0")
        containers = {"driver": "d1", "w-region-d1-r0": "w1", "w-region-d50-r0": "w2"}
        sl.apply_plan(containers, changes, runner)
        self.assertEqual(len(runner.calls), 3)
        for argv in runner.calls:
            self.assertEqual(argv[0], "docker")
            self.assertEqual(argv[1], "exec")
            self.assertNotIn("sh -c", " ".join(argv))
            self.assertIn("lab/shape.sh", argv)

    def test_missing_container_fails_before_any_exec(self):
        runner = FakeRunner()
        changes = sl.plan_swap(make_config(), "region-d1-r0", "region-d50-r0")
        with self.assertRaises(sl.SwapError):
            sl.apply_plan({"driver": "d1"}, changes, runner)
        self.assertEqual(runner.calls, [])


class RealMatrixPlanTests(unittest.TestCase):
    """Run against the configuration `lab/matrix.plan()` really emits (no stand-ins)."""

    def setUp(self):
        args = argparse.Namespace(image="doom-img:run", port=8080, subnet=None)
        self.project = PROJECT
        subnet = ipaddress.IPv4Network("172.30.200.0/24")
        self.configuration = matrix.plan(args, self.project, subnet)
        # Round-trip through JSON like the generated Compose file.
        self.config = json.loads(json.dumps(self.configuration["compose"]))
        self.workers = self.configuration["workers"]

    def race_pair(self):
        by_role = {}
        for wid, info in self.workers.items():
            by_role.setdefault(info["role"], {}).setdefault(info["delay"], wid)
        for role, delays in sorted(by_role.items()):
            if 1 in delays and 50 in delays:
                return delays[1], delays[50]
        self.fail("matrix plan has no same-role +1/+50 ms race pair")

    def test_real_service_names_are_prefixed_worker_ids(self):
        services = self.config["services"]
        for wid, info in self.workers.items():
            if info["delay"]:
                self.assertIn(f"w-{wid}", services)
                self.assertIn("NET_ADMIN", services[f"w-{wid}"]["cap_add"])

    def test_zero_delay_workers_are_not_required_to_be_shaped(self):
        zero = [wid for wid, info in self.workers.items() if not info["delay"]]
        self.assertTrue(zero, "expected zero-delay workers in the matrix plan")
        services = self.config["services"]
        self.assertNotIn("cap_add", services[f"w-{zero[0]}"])
        # Validation of the whole topology must still pass with them present.
        sl.validate_topology(self.config, ())

    def test_plan_swap_on_real_config_uses_w_prefixed_keys(self):
        near, far = self.race_pair()
        changes = sl.plan_swap(self.config, near, far)
        self.assertIn(f"w-{near}", changes)
        self.assertIn(f"w-{far}", changes)
        self.assertNotIn(near, changes)
        self.assertNotIn(far, changes)
        driver_ip = self.config["services"]["driver"]["environment"]["LAB_ADDR"]
        self.assertEqual(changes[f"w-{near}"], [(driver_ip, 50)])
        self.assertEqual(changes[f"w-{far}"], [(driver_ip, 1)])
        self.assertIn("driver", changes)

    def test_plan_swap_restore_on_real_config(self):
        near, far = self.race_pair()
        driver_ip = self.config["services"]["driver"]["environment"]["LAB_ADDR"]
        changes = sl.plan_swap(self.config, near, far, restore=True)
        self.assertEqual(changes[f"w-{near}"], [(driver_ip, 1)])
        self.assertEqual(changes[f"w-{far}"], [(driver_ip, 50)])

    def test_unshaped_selected_worker_is_rejected(self):
        near, far = self.race_pair()
        del self.config["services"][f"w-{far}"]["cap_add"]
        with self.assertRaises(sl.SwapError):
            sl.plan_swap(self.config, near, far)


class ConfigPathTests(unittest.TestCase):
    def test_generated_parent_and_compose_json_accepted(self):
        with tempfile.TemporaryDirectory(prefix=f"{PROJECT}-") as scratch:
            path = os.path.join(scratch, "compose.json")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("{}")
            self.assertEqual(sl.validate_config_path(PROJECT, path), os.path.realpath(path))

    def test_wrong_basename_or_parent_rejected(self):
        with tempfile.TemporaryDirectory(prefix=f"{PROJECT}-") as scratch:
            other = os.path.join(scratch, "other.json")
            open(other, "w").close()
            with self.assertRaises(sl.SwapError):
                sl.validate_config_path(PROJECT, other)
        with tempfile.TemporaryDirectory(prefix="unrelated-") as scratch:
            path = os.path.join(scratch, "compose.json")
            open(path, "w").close()
            with self.assertRaises(sl.SwapError):
                sl.validate_config_path(PROJECT, path)

    def test_etc_rejected(self):
        with self.assertRaises(sl.SwapError):
            sl.validate_config_path(PROJECT, "/etc/" + PROJECT + "-x/compose.json")


if __name__ == "__main__":
    unittest.main()
