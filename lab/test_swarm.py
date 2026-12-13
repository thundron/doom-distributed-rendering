"""Docker-free checks for the multi-container swarm launcher plan and options."""

import contextlib
import io
import json
import os
import re
import stat
import subprocess
import tempfile
import unittest
from ipaddress import IPv4Network
from pathlib import Path
from unittest.mock import MagicMock, patch

import run
import swarm


SUBNET = IPv4Network("172.30.240.0/24")
PROJECT = "doomswarm-" + "a" * 16


def make(*argv, lan="192.168.1.20"):
    args = swarm.parse(list(argv))
    return swarm.plan(args, PROJECT, SUBNET, lan)


def dry_run(*argv):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = swarm.main(["--dry-run", "--subnet", "172.30.240.0/24", *argv])
    return code, json.loads(out.getvalue())


class PlanTests(unittest.TestCase):
    def test_project_and_defaults(self):
        cfg = make()
        self.assertRegex(cfg["project"], r"^doomswarm-[0-9a-f]{16}$")
        self.assertEqual(cfg["mode"], "swarm")
        self.assertEqual(cfg["gameMode"], "coop")
        self.assertEqual(cfg["port"], 8080)
        self.assertEqual(cfg["scale"], "2")
        self.assertEqual(cfg["strategy"], "split")
        self.assertEqual(len(cfg["workers"]), 4)
        self.assertEqual(sorted(cfg["compose"]["services"]),
                         ["gateway", "swarm-config", "worker-0", "worker-1", "worker-2", "worker-3"])

    def test_dry_run_prints_plan_without_docker(self):
        with patch.object(run, "command", side_effect=AssertionError("docker must not run")), \
             patch.object(subprocess, "Popen", side_effect=AssertionError("node must not run")):
            code, plan = dry_run("--workers", "2")
            dht_code, dht_plan = dry_run("--workers", "2", "--public-dht")
        self.assertEqual(code, 0)
        self.assertEqual(plan["project"].split("-")[0], "doomswarm")
        self.assertIn("compose", plan)
        self.assertEqual(plan["workers"][0]["address"], "172.30.240.8")
        self.assertFalse(plan["hostDhtBridge"])
        self.assertNotIn("joinCodeFile", plan)
        self.assertEqual(dht_code, 0)
        self.assertTrue(dht_plan["hostDhtBridge"])
        self.assertEqual(dht_plan["joinCodeFile"], "dist/swarm-join.txt")

    def test_layer_grouping_default_and_uneven(self):
        cfg = make("--workers", "4", "--layer-size", "2")
        self.assertEqual(cfg["layers"], {"layer-0": ["worker-0", "worker-1"],
                                         "layer-1": ["worker-2", "worker-3"]})
        cfg = make("--workers", "5", "--layer-size", "2")
        self.assertEqual(cfg["layers"]["layer-2"], ["worker-4"])
        self.assertEqual(cfg["workers"][4]["layer"], "layer-2")

    def test_direct_tcp_default_disables_dht(self):
        cfg = make("--workers", "2")
        for wid in ("worker-0", "worker-1"):
            env = cfg["compose"]["services"][wid]["environment"]
            self.assertEqual(env["DISABLE_DHT"], "1")
            self.assertNotIn("DHT_BOOTSTRAP", env)
            self.assertEqual(env["DIRECT_PORT"], "49800")
            self.assertEqual(env["DIRECT_HOST"], "0.0.0.0")
            self.assertEqual(env["ROLE"], "any")
            self.assertEqual(env["MAX_SLOTS"], "4")
            self.assertEqual(env["NODE_KEYS_FILE"], f"/cfg/{wid}.keys.json")
            networks = cfg["compose"]["services"][wid]["networks"]
            self.assertEqual(set(networks), {"data"})  # no publish network: no DHT path
        gateway = cfg["compose"]["services"]["gateway"]["command"]
        self.assertIn("--disable-dht", gateway)
        self.assertNotIn("--bootstrap", gateway)
        self.assertFalse(cfg["hostDhtBridge"])
        self.assertNotIn("joinCodeFile", cfg)

    def test_public_dht_enables_gateway_and_host_bridge_while_keeping_workers_direct(self):
        cfg = make("--workers", "2", "--public-dht")
        for wid in ("worker-0", "worker-1"):
            service = cfg["compose"]["services"][wid]
            self.assertEqual(service["environment"]["DISABLE_DHT"], "1")
            self.assertEqual(set(service["networks"]), {"data"})
        gateway = cfg["compose"]["services"]["gateway"]["command"]
        self.assertEqual(gateway[gateway.index("--bootstrap") + 1], "public")
        self.assertNotIn("--disable-dht", gateway)
        self.assertTrue(cfg["hostDhtBridge"])
        self.assertEqual(cfg["joinCodeFile"], "dist/swarm-join.txt")

    def test_worker_and_gateway_addresses_on_private_data_network(self):
        cfg = make("--workers", "3")
        services = cfg["compose"]["services"]
        self.assertEqual(services["worker-0"]["networks"]["data"]["ipv4_address"], "172.30.240.8")
        self.assertEqual(services["worker-2"]["networks"]["data"]["ipv4_address"], "172.30.240.10")
        self.assertEqual(services["gateway"]["networks"]["data"]["ipv4_address"], "172.30.240.3")
        self.assertTrue(cfg["compose"]["networks"]["data"]["internal"])
        self.assertEqual(cfg["compose"]["networks"]["data"]["ipam"]["config"][0]["subnet"], "172.30.240.0/24")

    def test_workers_healthcheck_tcp_on_direct_port(self):
        cfg = make("--workers", "1")
        test = cfg["compose"]["services"]["worker-0"]["healthcheck"]["test"]
        self.assertEqual(test[:2], ["CMD", "node"])
        self.assertIn("49800", test[-1])
        self.assertIn("127.0.0.1", test[-1])

    def test_gateway_healthcheck_status_json(self):
        cfg = make("--workers", "1")
        test = cfg["compose"]["services"]["gateway"]["healthcheck"]["test"]
        self.assertIn("http://127.0.0.1:8080/status.json", test[-1])

    def test_gateway_command_and_depends_on(self):
        cfg = make("--workers", "4", "--scale", "1", "--strategy", "tiles", "--layer-size", "2")
        gateway = cfg["compose"]["services"]["gateway"]
        command = gateway["command"]
        self.assertEqual(command[:3], ["node", "swarm/cli.mjs", "gateway"])
        self.assertEqual(command[command.index("--keys") + 1], "/cfg/gateway.keys.json")
        self.assertEqual(command[command.index("--workers-file") + 1], "/cfg/workers.json")
        self.assertEqual(command[command.index("--scale") + 1], "1")
        self.assertEqual(command[command.index("--strategy") + 1], "tiles")
        self.assertEqual(command[command.index("--mode") + 1], "coop")
        self.assertEqual(command[command.index("--layer-size") + 1], "2")
        self.assertEqual(set(gateway["depends_on"]), {f"worker-{i}" for i in range(4)})
        for dep in gateway["depends_on"].values():
            self.assertEqual(dep["condition"], "service_healthy")
        self.assertEqual(gateway["volumes"], ["cfg:/cfg:ro"])

    def test_no_public_client_flag_is_forwarded_to_gateway(self):
        default_cmd = make("--workers", "2")["compose"]["services"]["gateway"]["command"]
        self.assertNotIn("--no-public-client", default_cmd)
        cfg = make("--workers", "2", "--no-public-client")
        command = cfg["compose"]["services"]["gateway"]["command"]
        self.assertIn("--no-public-client", command)
        self.assertEqual(command.count("--no-public-client"), 1)

    def test_game_mode_default_and_forwarding(self):
        default_cfg = make("--workers", "2")
        self.assertEqual(default_cfg["mode"], "swarm")
        self.assertEqual(default_cfg["gameMode"], "coop")
        gw_default = default_cfg["compose"]["services"]["gateway"]["command"]
        self.assertEqual(gw_default[gw_default.index("--mode") + 1], "coop")
        gen_default = json.loads(default_cfg["compose"]["services"]["swarm-config"]["environment"]["SWARM_PLAN"])
        self.assertEqual(gen_default["mode"], "coop")

        for game_mode in ("deathmatch", "solo"):
            cfg = make("--workers", "2", "--mode", game_mode)
            self.assertEqual(cfg["mode"], "swarm")
            self.assertEqual(cfg["gameMode"], game_mode)
            gw_cmd = cfg["compose"]["services"]["gateway"]["command"]
            self.assertEqual(gw_cmd[gw_cmd.index("--mode") + 1], game_mode)
            gen_plan = json.loads(cfg["compose"]["services"]["swarm-config"]["environment"]["SWARM_PLAN"])
            self.assertEqual(gen_plan["mode"], game_mode)


class ConfigServiceTests(unittest.TestCase):
    def test_swarm_config_uses_network_none_and_config_profile(self):
        cfg = make("--workers", "2")
        config = cfg["compose"]["services"]["swarm-config"]
        self.assertEqual(config["network_mode"], "none")
        self.assertNotIn("networks", config)
        self.assertNotIn("ports", config)
        self.assertEqual(config["profiles"], ["config"])
        self.assertEqual(config["command"][:2], ["node", "-e"])
        self.assertIn("cfg:/cfg", config["volumes"])
        self.assertIn("secrets:/secrets", config["volumes"])

    def test_only_gateway_publishes_and_only_swarm_config_is_network_none(self):
        cfg = make("--workers", "2")
        services = cfg["compose"]["services"]
        for name, service in services.items():
            if name != "swarm-config":
                self.assertNotEqual(service.get("network_mode"), "none", name)
        published = [name for name, s in services.items() if s.get("ports")]
        self.assertEqual(published, ["gateway"])

    def test_root_key_stays_out_of_cfg_volume_of_nodes(self):
        cfg = make("--workers", "2")
        services = cfg["compose"]["services"]
        for name in ("worker-0", "worker-1", "gateway"):
            self.assertNotIn("secrets", " ".join(services[name].get("volumes", [])), name)

    def test_generator_plan_carries_endpoints(self):
        cfg = make("--workers", "2", "--public-url", "wss://swarm.example/play")
        plan_json = json.loads(cfg["compose"]["services"]["swarm-config"]["environment"]["SWARM_PLAN"])
        self.assertEqual(plan_json["endpoints"], [
            "wss://swarm.example/play", "ws://192.168.1.20:8080/play", "ws://127.0.0.1:8080/play"])
        self.assertEqual(plan_json["bootstrap"], "none")
        self.assertEqual([w["id"] for w in plan_json["workers"]], ["worker-0", "worker-1"])


class PortAndBindTests(unittest.TestCase):
    def test_default_bind_is_all_interfaces(self):
        cfg = make("--workers", "1")
        self.assertEqual(cfg["compose"]["services"]["gateway"]["ports"], ["0.0.0.0:8080:8080"])
        self.assertEqual(cfg["bind"], "0.0.0.0")

    def test_custom_port_keeps_container_port(self):
        cfg = make("--workers", "1", "--port", "9090")
        self.assertEqual(cfg["compose"]["services"]["gateway"]["ports"], ["0.0.0.0:9090:8080"])
        self.assertEqual(cfg["endpoints"][0], "ws://192.168.1.20:9090/play")

    def test_local_only_binds_loopback(self):
        cfg = make("--workers", "1", "--local-only")
        self.assertEqual(cfg["compose"]["services"]["gateway"]["ports"], ["127.0.0.1:8080:8080"])
        self.assertEqual(cfg["endpoints"], ["ws://127.0.0.1:8080/play"])

    def test_public_url_is_prioritized_first(self):
        cfg = make("--workers", "1", "--public-url", "ws://203.0.113.5:8080/play")
        self.assertEqual(cfg["endpoints"], [
            "ws://203.0.113.5:8080/play", "ws://192.168.1.20:8080/play", "ws://127.0.0.1:8080/play"])
        local_cfg = make("--workers", "1", "--local-only", "--public-url", "wss://swarm.example/play")
        self.assertEqual(local_cfg["endpoints"], [
            "wss://swarm.example/play", "ws://127.0.0.1:8080/play"])


class ValidationTests(unittest.TestCase):
    def assertRejected(self, *argv):
        err = io.StringIO()
        with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as ctx:
            swarm.parse(list(argv))
        self.assertEqual(ctx.exception.code, 2, argv)

    def test_worker_bounds(self):
        self.assertRejected("--workers", "0")
        self.assertRejected("--workers", "65")
        self.assertRejected("--workers", "many")

    def test_slot_bounds(self):
        self.assertRejected("--slots", "0")
        self.assertRejected("--slots", "17")

    def test_layer_size_bounds(self):
        self.assertRejected("--layer-size", "0")
        self.assertRejected("--workers", "2", "--layer-size", "3")

    def test_port_bounds(self):
        self.assertRejected("--port", "0")
        self.assertRejected("--port", "65536")

    def test_scale_and_strategy_choices(self):
        self.assertRejected("--scale", "3")
        self.assertRejected("--strategy", "bogus")
        self.assertRejected("--mode", "bogus")
        self.assertRejected("--mode", "pvp")

    def test_public_url_scheme(self):
        self.assertRejected("--public-url", "http://example.com/play")
        self.assertRejected("--public-url", "ws://")

    def test_subnet_must_be_private_24(self):
        self.assertRejected("--subnet", "10.0.0.0/24")
        self.assertRejected("--subnet", "172.30.0.0/16")

    def test_valid_options_accepted(self):
        args = swarm.parse(["--workers", "64", "--slots", "16", "--layer-size", "64",
                            "--scale", "2x1", "--strategy", "adaptive", "--mode", "deathmatch", "--port", "65535",
                            "--public-url", "wss://example.com/play", "--subnet", "172.30.240.0/24"])
        self.assertEqual(args.workers, 64)
        self.assertEqual(args.strategy, "adaptive")
        self.assertEqual(args.mode, "deathmatch")


class ArtifactTests(unittest.TestCase):
    def test_artifact_modes_and_contents(self):
        files = {name: f"content of {name}\n" for name in swarm.ARTIFACTS}
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "dist"
            written = swarm.write_artifacts(out, files)
            self.assertEqual(written, sorted(swarm.ARTIFACTS))
            for name, mode in swarm.ARTIFACTS.items():
                path = out / name
                self.assertEqual(path.read_text(), files[name])
                self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), mode, name)
            self.assertEqual(stat.S_IMODE(os.stat(out / "swarm-root.key.json").st_mode), 0o600)

    def test_client_html_is_owner_only(self):
        # doom-client.html embeds a signed client invite token, so it must never be world-readable.
        self.assertEqual(swarm.ARTIFACTS["doom-client.html"], 0o600)

    def test_missing_artifact_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                swarm.write_artifacts(Path(tmp) / "dist", {"doom-client.html": "x"})


class ProjectIsolationTests(unittest.TestCase):
    def test_no_other_project_name_is_used(self):
        cfg = make("--workers", "2")
        text = json.dumps(cfg["compose"])
        self.assertNotIn("doomlab", text)
        self.assertNotIn("doomlab-matrix", text)

    def test_generator_uses_image_cli_only(self):
        self.assertIn("swarm/cli.mjs", swarm.GENERATOR)
        self.assertIn("export-server", swarm.GENERATOR)
        self.assertIn("build-client", swarm.GENERATOR)
        self.assertIn("'--mode', plan.mode", swarm.GENERATOR)
        self.assertNotRegex(swarm.GENERATOR, re.compile(r"/app/build|/Users/"))


class HostDhtBridgeTests(unittest.TestCase):
    def test_bridge_ready_prints_key_nat_and_join_code(self):
        for hole_punchable, expected_nat in ((True, "hole-punchable"), (False, "symmetric NAT")):
            with tempfile.TemporaryDirectory() as tmp:
                out_dir = Path(tmp) / "dist"
                out_dir.mkdir()
                client = out_dir / "doom-client.html"
                client.write_text("<html></html>")
                scratch = Path(tmp) / "scratch"
                scratch.mkdir()

                proc = MagicMock()
                proc.poll.return_value = None

                def fake_popen(argv, **_kwargs):
                    ready_path = Path(argv[argv.index("--ready-file") + 1])
                    ready_path.write_text(json.dumps({
                        "dhtKey": "ab" * 32,
                        "joinCode": "doomswarm://join#testcode",
                        "nat": {"host": "203.0.113.9", "port": 41234 if hole_punchable else 0,
                                "holePunchable": hole_punchable},
                    }))
                    return proc

                err = io.StringIO()
                with patch.object(subprocess, "Popen", side_effect=fake_popen) as popen_mock, \
                     contextlib.redirect_stderr(err):
                    bridge = swarm.start_host_dht_bridge(8080, client, out_dir, scratch)

                self.assertIs(bridge, proc)
                argv = popen_mock.call_args.args[0]
                self.assertEqual(argv[:4], ["node", "swarm/dht-bridge.mjs", "--target", "ws://127.0.0.1:8080/play"])
                self.assertEqual(argv[argv.index("--invite-file") + 1], str(client))
                self.assertEqual(argv[argv.index("--out-code") + 1], str(out_dir / "swarm-join.txt"))
                text = err.getvalue()
                self.assertIn(f"DHT bridge key: {'ab' * 32}", text)
                self.assertIn(expected_nat, text)
                self.assertNotIn("203.0.113.9", text, "operator WAN IP must never be printed")
                if hole_punchable:
                    self.assertIn("hole-punchable (UDP port 41234)", text)
                else:
                    self.assertNotIn("UDP port", text)
                self.assertIn("Join code: doomswarm://join#testcode", text)
                self.assertIn(str(out_dir / "swarm-join.txt"), text)

    def test_bridge_breaks_early_if_process_exits(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "dist"
            out_dir.mkdir()
            client = out_dir / "doom-client.html"
            client.write_text("<html></html>")
            scratch = Path(tmp) / "scratch"
            scratch.mkdir()

            proc = MagicMock()
            proc.poll.return_value = 1
            proc.returncode = 1

            err = io.StringIO()
            with patch.object(subprocess, "Popen", return_value=proc), \
                 patch.object(swarm.time, "sleep", side_effect=AssertionError("should not sleep after exit")), \
                 contextlib.redirect_stderr(err):
                bridge = swarm.start_host_dht_bridge(8080, client, out_dir, scratch)

            self.assertIs(bridge, proc)
            self.assertIn("exited early (code 1)", err.getvalue())

    def test_launch_terminates_bridge_on_interrupt(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "dist"
            args = swarm.parse(["--workers", "1", "--public-dht", "--no-tui", "--image", "preexisting:1",
                                "--out-dir", str(out_dir)])
            cfg = swarm.plan(args, PROJECT, SUBNET, "192.168.1.20")
            artifact_payload = json.dumps({
                "schema": "doom-swarm-artifacts/1",
                "files": {name: f"data:{name}" for name in swarm.ARTIFACTS},
            })
            proc = MagicMock()
            proc.poll.return_value = None

            def fake_run(argv, **_kwargs):
                if "swarm-config" in argv:
                    return 0, artifact_payload
                if "wait" in argv:
                    raise KeyboardInterrupt()
                return 0, ""

            def fake_popen(argv, **_kwargs):
                ready_path = Path(argv[argv.index("--ready-file") + 1])
                ready_path.write_text(json.dumps({
                    "dhtKey": "cd" * 32,
                    "joinCode": "doomswarm://join#abc",
                    "nat": {"holePunchable": True, "host": "198.51.100.1", "port": 50000},
                }))
                return proc

            err = io.StringIO()
            with patch.object(run, "command", side_effect=fake_run), \
                 patch.object(subprocess, "Popen", side_effect=fake_popen), \
                 contextlib.redirect_stderr(err), \
                 self.assertRaises(KeyboardInterrupt):
                swarm.launch(args, cfg)

            proc.terminate.assert_called_once()
            proc.wait.assert_called_once()


class MonitorTests(unittest.TestCase):
    def test_no_tui_flag_defaults_off_and_parses(self):
        self.assertFalse(swarm.parse(["--workers", "2"]).no_tui)
        self.assertTrue(swarm.parse(["--workers", "2", "--no-tui"]).no_tui)

    def test_plan_records_tui_setting(self):
        self.assertTrue(make("--workers", "2")["tui"])
        self.assertFalse(make("--workers", "2", "--no-tui")["tui"])

    def test_build_monitor_argv_plain_and_with_join_code(self):
        client = Path("dist/doom-client.html")
        self.assertEqual(swarm.build_monitor_argv(8080, client), [
            "node", "swarm/monitor.mjs", "--url", "http://127.0.0.1:8080",
            "--client-file", str(client)])
        argv = swarm.build_monitor_argv(9090, client, Path("dist/swarm-join.txt"))
        self.assertEqual(argv[argv.index("--url") + 1], "http://127.0.0.1:9090")
        self.assertEqual(argv[argv.index("--join-code-file") + 1], str(Path("dist/swarm-join.txt")))

    def test_launch_skips_dashboard_when_no_tui_or_not_a_tty(self):
        payload = json.dumps({"schema": "doom-swarm-artifacts/1",
                              "files": {name: f"data:{name}" for name in swarm.ARTIFACTS}})
        for extra in (["--no-tui"], []):
            with tempfile.TemporaryDirectory() as tmp:
                out_dir = Path(tmp) / "dist"
                args = swarm.parse(["--workers", "1", "--image", "preexisting:1",
                                    "--out-dir", str(out_dir), *extra])
                cfg = swarm.plan(args, PROJECT, SUBNET, "192.168.1.20")
                calls = []

                def fake_run(argv, **_kwargs):
                    calls.append(argv)
                    if "swarm-config" in argv:
                        return 0, payload
                    return 0, ""

                with patch.object(run, "command", side_effect=fake_run), \
                     patch.object(swarm, "start_monitor", side_effect=AssertionError("no dashboard")) as monitor, \
                     contextlib.redirect_stdout(io.StringIO()), \
                     contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(swarm.launch(args, cfg), 0)
                monitor.assert_not_called()
                self.assertTrue(any("wait" in argv for argv in calls), extra)


if __name__ == "__main__":
    unittest.main()
