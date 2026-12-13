"""Docker-free checks for the simulated placement matrix plan."""

import argparse
import contextlib
import io
import ipaddress
import json
import unittest
from unittest.mock import patch

import matrix
import run


SUBNET = run.isolated_subnet("172.29.244.0/24")
PROJECT = "doomlab-matrix-test"


def plan(*argv):
    return matrix.plan(matrix.parse(list(argv)), PROJECT, SUBNET)


def worker_names(configuration):
    return sorted(name for name in configuration["compose"]["services"] if name.startswith("w-"))


def shape(service):
    argv = service["command"]
    if argv[:2] != ["sh", "lab/shape.sh"]:
        return {}
    end = argv.index("--")
    return {ip: int(delay) for ip, delay in zip(argv[2:end:2], argv[3:end:2])}


class CellTest(unittest.TestCase):
    def setUp(self):
        self.cells = matrix.build_cells()
        self.by_id = {cell["id"]: cell for cell in self.cells}

    def test_thirty_one_runnable_cells(self):
        self.assertEqual(len(self.cells), 31)
        self.assertEqual(len(self.by_id), 31)
        local = [cell for cell in self.cells if cell["placement"] == "local"]
        self.assertEqual([cell["strategy"] for cell in local], ["full"])
        for placement in ("container", "building", "region", "remote-region", "mixed"):
            strategies = [cell["strategy"] for cell in self.cells if cell["placement"] == placement]
            self.assertEqual(strategies, list(matrix.STRATEGY_NAMES))

    def test_fixed_columns_match_the_fleet_defaults(self):
        expected = {"full": (1, [["full"]]), "split": (2, [["left"], ["right"]]),
                    "tiles": (3, [["x0-106"], ["x106-213"], ["x213-320"]]),
                    "race-full": (1, [["full", "full"]]),
                    "race-tiles": (2, [["left", "left"], ["right", "right"]]),
                    "adaptive": (2, [["left", "left"], ["right", "right"]])}
        for strategy, (tiles, slots) in expected.items():
            cell = self.by_id[f"building-{strategy}"]
            self.assertEqual(cell["tileCount"], tiles)
            roles = [[c["role"] for c in cell["candidates"] if c["slot"] == s] for s in range(tiles)]
            self.assertEqual(roles, slots)
            self.assertEqual(len(cell["candidates"]), tiles * cell["perSlot"])

    def test_layout_boundaries_are_floor_of_i_times_320_over_n(self):
        self.assertEqual([(t["x0"], t["x1"], t["role"]) for t in matrix.layout(3)],
                         [(0, 106, "x0-106"), (106, 213, "x106-213"), (213, 320, "x213-320")])
        self.assertEqual([t["role"] for t in matrix.layout(2)], ["left", "right"])
        self.assertEqual([t["role"] for t in matrix.layout(1)], ["full"])

    def test_placement_delays_are_exact_and_symmetric(self):
        for placement, delay in (("container", 0), ("building", 1), ("region", 8), ("remote-region", 50)):
            for strategy in matrix.STRATEGY_NAMES:
                cell = self.by_id[f"{placement}-{strategy}"]
                self.assertEqual({c["delay"] for c in cell["candidates"]}, {delay}, cell["id"])
        self.assertEqual({c["delay"] for c in self.by_id["local-full"]["candidates"]}, {0})

    def test_mixed_row_has_near_and_far_groups(self):
        full = self.by_id["mixed-full"]["candidates"]
        self.assertEqual([c["delay"] for c in full], [1])
        race_full = [c["delay"] for c in self.by_id["mixed-race-full"]["candidates"]]
        self.assertEqual(sorted(race_full), [1, 50])
        split = [c["delay"] for c in self.by_id["mixed-split"]["candidates"]]
        self.assertEqual(split, [1, 50])  # first near, last far
        tiles = [c["delay"] for c in self.by_id["mixed-tiles"]["candidates"]]
        self.assertEqual(tiles, [1, 50, 1])
        for strategy in ("race-tiles", "adaptive"):
            for slot in (0, 1):
                group = [c["delay"] for c in self.by_id[f"mixed-{strategy}"]["candidates"] if c["slot"] == slot]
                self.assertEqual(sorted(group), [1, 50], (strategy, slot))

    def test_competing_candidates_in_one_cell_are_distinct_endpoints(self):
        for cell in self.cells:
            workers = [c["worker"] for c in cell["candidates"]]
            self.assertEqual(len(set(workers)), len(workers), cell["id"])

    def test_labels_are_simulated_and_fit_the_server_cap(self):
        for cell in self.cells:
            self.assertLessEqual(len(cell["menuLabel"]), matrix.MAX_LABEL, cell["id"])
            if cell["kind"] == "simulated":
                self.assertTrue(cell["menuLabel"].startswith("SIMULATED "), cell["id"])
            else:
                self.assertTrue(cell["menuLabel"].startswith("LOCAL "), cell["id"])

    def test_fleet_configs_match_exact_role_and_shape(self):
        for cell in self.cells:
            config = matrix.fleet_config(cell)
            self.assertEqual(matrix.validate_config(cell, json.loads(json.dumps(config))), config)
            self.assertEqual(set(config), {"strategy", "tileCount", "candidates"})
            for entry in config["candidates"]:
                self.assertEqual(set(entry), {"id", "label", "location", "slot", "keyFile"})
                self.assertTrue(entry["keyFile"].startswith("/state/"))
                self.assertEqual(matrix.STATE_DIR + "/" + entry["id"] + ".key", entry["keyFile"])
            with self.assertRaises(ValueError):
                bad = json.loads(json.dumps(config))
                bad["candidates"] = bad["candidates"][1:]
                matrix.validate_config(cell, bad)


class PlanTest(unittest.TestCase):
    def setUp(self):
        self.configuration = plan()
        self.services = self.configuration["compose"]["services"]

    def test_sharing_is_by_role_delay_and_replica(self):
        workers = self.configuration["workers"]
        self.assertEqual(len(workers), 36)  # 9 keys per placement x 4 distinct delays
        self.assertEqual(len(worker_names(self.configuration)), 36)
        ids = {cell["id"]: cell["candidates"] for cell in self.configuration["cells"]}
        self.assertEqual(ids["local-full"], ids["container-full"])
        self.assertIn("full-d0-r2", ids["container-race-full"])
        self.assertEqual(ids["mixed-full"], ["full-d1-r1"])
        self.assertIn("full-d1-r1", ids["building-full"])  # mixed reuses building/remote keys
        self.assertIn("left-d50-r1", ids["mixed-race-tiles"])
        for wid, info in workers.items():
            self.assertEqual(wid, f"{info['role']}-d{info['delay']}-r{info['replica']}")

    def test_worker_roles_delays_and_readiness(self):
        for wid, info in self.configuration["workers"].items():
            service = self.services[f"w-{wid}"]
            self.assertEqual(service["environment"]["ROLE"], info["role"])
            self.assertEqual(service["environment"]["READY_FILE"], f"/state/{wid}.key")
            self.assertEqual(service["healthcheck"]["test"], ["CMD", "test", "-s", f"/state/{wid}.key"])
            self.assertEqual(service["depends_on"], {"bootstrap": {"condition": "service_healthy"}})
            if info["delay"]:
                self.assertEqual(shape(service), {self.configuration["compose"]["services"]["driver"]
                                                  ["networks"]["data"]["ipv4_address"]: info["delay"]})
                self.assertIn("NET_ADMIN", service["cap_add"])
            else:
                self.assertEqual(shape(service), {})
                self.assertNotIn("cap_add", service)

    def test_driver_shapes_every_delayed_destination_once(self):
        driver = self.services["driver"]
        expected = {info["address"]: info["delay"] for info in self.configuration["workers"].values()
                    if info["delay"]}
        self.assertEqual(shape(driver), expected)
        self.assertEqual(set(shape(driver).values()), {1, 8, 50})
        self.assertEqual(len(shape(driver)), 27)  # all delayed worker endpoints

    def test_driver_waits_for_all_workers_and_config(self):
        driver = self.services["driver"]
        depends = driver["depends_on"]
        for name in worker_names(self.configuration):
            self.assertEqual(depends[name], {"condition": "service_healthy"})
        self.assertEqual(depends["matrix-config"], {"condition": "service_completed_successfully"})
        self.assertEqual(driver["volumes"], ["state:/state:ro", "cfg:/cfg:ro"])
        self.assertEqual(self.configuration["waitTimeout"], matrix.WAIT_TIMEOUT)

    def test_manifest_hides_nothing_private_and_points_at_mounted_configs(self):
        manifest = self.configuration["setups"]
        self.assertEqual(manifest["defaultId"], "local-full")
        matrix.validate_manifest(manifest)
        self.assertEqual(len(manifest["presets"]), 31)
        local = [p for p in manifest["presets"] if p["mode"] == "local"]
        self.assertEqual(local, [{"id": "local-full", "label": local[0]["label"], "mode": "local",
                                  "matrix": {"placement": "local", "strategy": "full", "kind": "local"}}])
        self.assertNotIn("fleetFile", local[0])
        for preset in manifest["presets"]:
            if preset["mode"] == "local":
                continue
            self.assertEqual(preset["mode"], "fleet")
            self.assertEqual(preset["fleetFile"], f"/cfg/{preset['id']}.json")
            self.assertNotIn("keyFile", json.dumps(preset))
        helper = self.services["matrix-config"]
        self.assertEqual(helper["network_mode"], "none")
        self.assertNotIn("networks", helper)
        files = json.loads(helper["environment"]["MATRIX_FILES"])
        self.assertEqual(sorted(files), self.configuration["fleetFiles"])
        self.assertEqual(len(files), 30)
        for preset in manifest["presets"]:
            if preset["mode"] == "local":
                continue
            config = json.loads(files[f"{preset['id']}.json"])
            cell = next(c for c in matrix.build_cells() if c["id"] == preset["id"])
            matrix.validate_config(cell, config)

    def test_only_the_viewer_publishes_and_no_dht_port_is_exposed(self):
        viewer = self.services.pop("viewer")
        self.assertEqual(viewer["ports"], ["127.0.0.1:8080:8080"])
        self.assertTrue(all("ports" not in s for s in self.services.values()))
        self.assertTrue(all(set(s["networks"]) == {"data"} for s in self.services.values()
                            if "networks" in s and s is not viewer))

    def test_config_writer_has_no_network_and_is_not_gated_on_data(self):
        helper = self.services["matrix-config"]
        self.assertEqual(helper["network_mode"], "none")
        self.assertNotIn("networks", helper)
        self.assertNotIn("depends_on", helper)
        self.assertEqual(helper["volumes"], ["cfg:/cfg"])

    def test_no_data_service_starts_before_bootstrap_is_healthy(self):
        def gated(name):
            for dep, spec in self.services[name].get("depends_on", {}).items():
                if dep == "bootstrap" and spec == {"condition": "service_healthy"}:
                    return True
                if gated(dep):
                    return True
            return False

        on_data = [name for name, s in self.services.items()
                   if "data" in s.get("networks", {}) and name != "bootstrap"]
        self.assertIn("driver", on_data)
        self.assertIn("matrix-config", self.services)
        self.assertTrue(all(gated(name) for name in on_data), on_data)
        self.assertFalse(gated("bootstrap"))

    def test_workers_get_unique_private_addresses(self):
        addresses = [info["address"] for info in self.configuration["workers"].values()]
        self.assertEqual(len(set(addresses)), len(addresses))
        network = ipaddress.IPv4Network(SUBNET)
        self.assertTrue(all(ipaddress.IPv4Address(a) in network for a in addresses))

    def test_dry_run_prints_plan_without_docker(self):
        out = io.StringIO()
        with patch.object(matrix.subprocess, "Popen", side_effect=AssertionError("no docker")), \
                contextlib.redirect_stdout(out):
            self.assertEqual(matrix.main(["--dry-run", "--subnet", "172.29.244.0/24"]), 0)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["mode"], "matrix")
        self.assertEqual(payload["label"], matrix.LABEL)
        self.assertEqual(len(payload["cells"]), 31)

    def test_port_and_option_validation(self):
        with self.assertRaises(SystemExit):
            matrix.parse(["--port", "65536"])
        with self.assertRaises(SystemExit):
            matrix.parse(["--port", "0"])
        args = matrix.parse(["--open", "--image", "doomlab:test"])
        self.assertEqual((args.port, args.open, args.image, args.dry_run), (8080, True, "doomlab:test", False))


class LaunchTest(unittest.TestCase):
    def test_launch_reuses_the_view_lifecycle_with_matrix_timeout(self):
        seen = {}

        def fake_launch(launch_args, configuration):
            seen["args"] = launch_args
            seen["timeout"] = configuration["waitTimeout"]
            return 0

        with patch.object(matrix.run, "launch", side_effect=fake_launch), \
                patch.object(matrix.signal, "signal"):
            self.assertEqual(matrix.main(["--port", "9001", "--subnet", "172.29.244.0/24", "--image", "x:y"]), 0)
        self.assertIsInstance(seen["args"], argparse.Namespace)
        self.assertEqual((seen["args"].action, seen["args"].menu, seen["args"].port), ("view", True, 9001))
        self.assertEqual(seen["args"].image, "x:y")
        self.assertEqual(seen["timeout"], matrix.WAIT_TIMEOUT)


if __name__ == "__main__":
    unittest.main()
