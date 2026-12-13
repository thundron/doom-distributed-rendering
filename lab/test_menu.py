"""Docker-free checks for the fixed setup menu, its manifest, shaping and browser opener."""

import contextlib
import io
import ipaddress
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import run


SUBNET = run.isolated_subnet("172.29.244.0/24")
PROJECT = "doomlab-menu-test"
LAB = Path(__file__).resolve().parent
REMOTE_SUFFIXES = ("-full", "-left", "-right", "-spare")


def menu(*extra):
    args = run.parse(["view", "--menu", *extra])
    return run.plan_menu(args, PROJECT, SUBNET)


def data_addresses(plan):
    return [s["networks"]["data"]["ipv4_address"] for s in plan["compose"]["services"].values()
            if "data" in s.get("networks", {}) and "ipv4_address" in s["networks"]["data"]]


def shape(service):
    argv = service["command"]
    if argv[:2] != ["sh", "lab/shape.sh"]:
        return {}
    end = argv.index("--")
    return {ip: int(delay) for ip, delay in zip(argv[2:end:2], argv[3:end:2])}


class ManifestTest(unittest.TestCase):
    def test_fixed_preset_ids_modes_and_state_dirs(self):
        manifest = run.setups_manifest()
        run.validate_setups(manifest)
        self.assertEqual(manifest["defaultId"], "local")
        self.assertEqual([p["id"] for p in manifest["presets"]],
                         ["local", "building-full", "region-full", "region-split", "cross-split", "cross-recovery"])
        self.assertEqual([p["mode"] for p in manifest["presets"]],
                         ["local", "full", "full", "split", "split", "recovery"])
        for preset in manifest["presets"]:
            if preset["mode"] == "local":
                self.assertNotIn("stateDir", preset)
            else:
                self.assertEqual(preset["stateDir"], f"/state/{preset['id']}")
            self.assertTrue(preset["label"].strip())

    def test_labels_carry_round_trip_values(self):
        labels = {p["id"]: p["label"] for p in run.setups_manifest()["presets"]}
        self.assertIn("+2 ms RTT", labels["building-full"])
        self.assertIn("+16 ms RTT", labels["region-full"])
        self.assertIn("+100 ms RTT", labels["cross-split"])
        self.assertIn("recovery", labels["cross-recovery"].lower())

    def test_validator_rejects_bad_manifests(self):
        good = run.setups_manifest()
        bad_cases = {
            "uppercase id": lambda m: m["presets"][0].update(id="Local"),
            "leading digit": lambda m: m["presets"][0].update(id="1local"),
            "too long": lambda m: m["presets"][0].update(id="a" * 41),
            "duplicate": lambda m: m["presets"].append(dict(m["presets"][0])),
            "unknown mode": lambda m: m["presets"][1].update(mode="bogus"),
            "relative stateDir": lambda m: m["presets"][1].update(stateDir="state/x"),
            "remote without stateDir": lambda m: m["presets"][1].pop("stateDir"),
            "missing default": lambda m: m.update(defaultId="nope"),
            "empty label": lambda m: m["presets"][0].update(label="  "),
        }
        for name, mutate in bad_cases.items():
            with self.subTest(name=name):
                manifest = json.loads(json.dumps(good))
                mutate(manifest)
                with self.assertRaises(ValueError):
                    run.validate_setups(manifest)


class MenuPlanTest(unittest.TestCase):
    def test_environment_carries_manifest(self):
        plan = menu()
        driver = plan["compose"]["services"]["driver"]
        self.assertEqual(json.loads(driver["environment"]["DOOM_SETUPS"]), run.setups_manifest())
        self.assertEqual(driver["environment"]["MODE"], "local")
        self.assertEqual(driver["environment"]["STATE_DIR"], "/state")
        self.assertEqual(driver["environment"]["HOST"], "0.0.0.0")
        self.assertEqual(driver["command"][-2:], ["node", "app/server.mjs"])

    def test_one_worker_per_remote_role_with_private_state_dir(self):
        plan = menu()
        services = plan["compose"]["services"]
        driver_ip = services["driver"]["networks"]["data"]["ipv4_address"]
        expected = {
            "building-full": {"full": 1}, "region-full": {"full": 8},
            "region-split": {"left": 8, "right": 8}, "cross-split": {"left": 1, "right": 50},
            "cross-recovery": {"left": 1, "right": 50, "spare": 1},
        }
        for preset, roles in expected.items():
            for name, delay in roles.items():
                service = services[f"{preset}-{name}"]
                with self.subTest(preset=preset, name=name):
                    self.assertEqual(service["environment"]["READY_FILE"], f"/state/{preset}/{name}.key")
                    self.assertEqual(service["environment"]["ROLE"], "right" if name == "spare" else name)
                    self.assertEqual(service["environment"]["DHT_PRIVATE_LAN"], "1")
                    self.assertEqual(service["volumes"], ["state:/state"])
                    self.assertEqual(plan["presets"][preset]["links"][name]["eachWayMs"], delay)
                    self.assertEqual(plan["presets"][preset]["links"][name]["addedRttMs"], 2 * delay)
                    # Worker egress shapes exactly one destination: the driver, same delay.
                    self.assertEqual(shape(service), {driver_ip: delay})
                    self.assertIn("NET_ADMIN", service["cap_add"])

    def test_addresses_unique_and_inside_subnet(self):
        addrs = data_addresses(menu())
        self.assertEqual(len(addrs), len(set(addrs)))
        for address in addrs:
            self.assertIn(ipaddress.IPv4Address(address), SUBNET)

    def test_driver_shapes_every_remote_destination_with_grouped_bands(self):
        plan = menu()
        mapping = shape(plan["compose"]["services"]["driver"])
        expected = {}
        for entry in plan["presets"].values():
            for link in entry["links"].values():
                expected[link["address"]] = link["eachWayMs"]
        self.assertEqual(mapping, expected)
        self.assertEqual(set(mapping.values()), {1, 8, 50})  # three delayed bands plus the default
        self.assertEqual(len(mapping), 9)

    def test_local_preset_has_no_remote_workers(self):
        plan = menu()
        self.assertEqual(plan["presets"]["local"], {"mode": "local", "profile": "local", "links": {}})
        self.assertFalse(any(name.startswith("local-") for name in plan["compose"]["services"]))

    def test_only_viewer_publishes_loopback_port(self):
        plan = menu("--port", "8123")
        services = plan["compose"]["services"]
        self.assertEqual(services["viewer"]["ports"], ["127.0.0.1:8123:8080"])
        for name, service in services.items():
            if name != "viewer":
                self.assertNotIn("ports", service, name)
        self.assertEqual(set(services["viewer"]["networks"]), {"data", "publish"})
        remote = [name for name in services if name.endswith(REMOTE_SUFFIXES)]
        self.assertEqual(set(services["driver"]["depends_on"]), set(remote))
        for name in remote:
            self.assertEqual(services[name]["depends_on"]["bootstrap"]["condition"], "service_healthy")

    def test_menu_is_view_only_and_rejects_single_setup_flags(self):
        for argv in [["bench", "--menu"], ["--menu", "--mode", "split"], ["--menu", "--profile", "local"],
                     ["bench", "--open"]]:
            with self.subTest(argv=argv), contextlib.redirect_stderr(io.StringIO()), \
                    self.assertRaises(SystemExit) as exc:
                run.parse(argv)
            self.assertEqual(exc.exception.code, 2)

    def test_single_view_still_accepts_open_flag(self):
        args = run.parse(["view", "--open"])
        self.assertTrue(args.open)
        self.assertFalse(args.menu)
        self.assertEqual((args.mode, args.profile), ("split", "local"))


class ShapeScriptTest(unittest.TestCase):
    """Run lab/shape.sh with fake ip/tc to check qdisc band and filter grouping."""

    def run_shape(self, pairs):
        with tempfile.TemporaryDirectory() as bin_dir:
            log = Path(bin_dir) / "tc.log"
            ip = Path(bin_dir) / "ip"
            tc = Path(bin_dir) / "tc"
            ip.write_text("#!/bin/sh\necho '7: eth1    inet 172.28.1.9/32 scope global eth1'\n")
            tc.write_text(f'#!/bin/sh\necho "$@" >> {log}\n')
            ip.chmod(0o755)
            tc.chmod(0o755)
            flat = [item for pair in pairs for item in pair]
            env = {"PATH": f"{bin_dir}:{os.environ['PATH']}", "LAB_ADDR": "172.28.1.9"}
            subprocess.run(["sh", str(LAB / "shape.sh"), *flat, "--", "true"], env=env, check=True,
                           stderr=subprocess.PIPE)
            return log.read_text().splitlines() if log.exists() else []

    def test_equal_delays_share_one_band_and_each_destination_gets_a_filter(self):
        lines = self.run_shape([("172.28.1.10", "1"), ("172.28.1.11", "50"),
                                ("172.28.1.12", "1"), ("172.28.1.13", "8")])
        self.assertTrue(any("prio bands 4" in line for line in lines), lines)
        netems = [line for line in lines if "netem" in line]
        self.assertEqual(len(netems), 3)
        self.assertTrue(any("parent 1:2" in line and "delay 1ms" in line for line in netems), netems)
        self.assertTrue(any("parent 1:3" in line and "delay 50ms" in line for line in netems), netems)
        self.assertTrue(any("parent 1:4" in line and "delay 8ms" in line for line in netems), netems)
        filters = [line for line in lines if line.startswith("filter ")]
        self.assertEqual(len(filters), 4)
        expected = {"172.28.1.10": "1:2", "172.28.1.11": "1:3", "172.28.1.12": "1:2", "172.28.1.13": "1:4"}
        for line in filters:
            dst = line.split("dst ")[1].split("/")[0]
            self.assertIn(f"flowid {expected[dst]}", line)
        self.assertEqual(len({line.split("prio ")[1].split()[0] for line in filters}), 4)

    def test_single_delay_uses_one_delayed_band(self):
        lines = self.run_shape([("172.28.1.10", "8")])
        self.assertTrue(any("prio bands 2" in line for line in lines), lines)
        self.assertEqual(len([line for line in lines if "netem" in line]), 1)

    def test_no_pairs_leaves_qdisc_untouched(self):
        self.assertEqual(self.run_shape([]), [])

    def test_more_than_fifteen_distinct_delays_fail_before_any_qdisc(self):
        pairs = [(f"172.28.1.{10 + i}", str(i + 1)) for i in range(16)]
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(subprocess.CalledProcessError):
            self.run_shape(pairs)


class OpenBrowserTest(unittest.TestCase):
    def test_linux_without_display_never_launches_anything(self):
        with patch.object(run.subprocess, "Popen") as popen:
            self.assertFalse(run.open_browser("http://127.0.0.1:8080/", system="linux", environ={}))
        popen.assert_not_called()

    def test_linux_with_display_uses_detached_xdg_open(self):
        with patch.object(run.subprocess, "Popen") as popen:
            self.assertTrue(run.open_browser("http://127.0.0.1:8080/", system="linux", environ={"DISPLAY": ":0"}))
        self.assertEqual(popen.call_args.args[0], ["xdg-open", "http://127.0.0.1:8080/"])
        self.assertTrue(popen.call_args.kwargs["start_new_session"])

    def test_macos_uses_open_without_waiting(self):
        with patch.object(run.subprocess, "Popen") as popen:
            self.assertTrue(run.open_browser("http://127.0.0.1:8080/", system="darwin", environ={}))
        self.assertEqual(popen.call_args.args[0], ["open", "http://127.0.0.1:8080/"])
        popen.return_value.wait.assert_not_called()

    def test_text_terminal_without_display_is_not_used(self):
        with patch.object(run.subprocess, "Popen") as popen:
            run.open_browser("http://127.0.0.1:8080/", system="linux", environ={"TERM": "xterm"})
        popen.assert_not_called()

    def test_missing_opener_is_best_effort(self):
        with patch.object(run.subprocess, "Popen", side_effect=FileNotFoundError("open")):
            self.assertFalse(run.open_browser("http://127.0.0.1:8080/", system="darwin", environ={}))


if __name__ == "__main__":
    unittest.main()
