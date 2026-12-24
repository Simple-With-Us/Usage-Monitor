"""Offline mutation-boundary tests; all credentials and state are synthetic."""
import copy
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("activation", Path(__file__).with_name("activate-kimi-zcode.py"))
M = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(M)


class FakeAPI:
    def __init__(self):
        self.root = "existing:" + "r" * 43
        self.hub = json.dumps([{"id": "clutch.mac", "platform": "clutch", "token": "h" * 43}])
        self.state = {"/": {M.ROOT_MAP: self.root}, "/telemetry": {M.HUB_MAP: self.hub}}
        self.writes = []
        self.verify_count = 0
        self.before_verify = None
        self.fail_step = None
        self.corrupt_step = None

    def verify(self):
        self.verify_count += 1
        if self.before_verify:
            self.before_verify(self)

    def read(self, path, name=None):
        return set(self.state[path]) if name is None else self.state[path][name]

    def write(self, path, name, value, create):
        index = len(self.writes)
        self.writes.append((path, name, value, create))
        if self.fail_step == index:
            raise M.Stop("write outcome unknown; reconcile, never retry")
        self.state[path][name] = "corrupt" if self.corrupt_step == index else value


def manifest(api):
    return {"project": "fake-project", "grants": {
        key: {"path": "/fake/private/" + key, "id": "fake-id-" + key,
              "name": "um-" + key.replace("root", "runtime").replace("_", "-"),
              "expiresAt": "2099-01-01T00:00:00Z"}
        for key in ("root_read", "root_write", "telemetry_read", "telemetry_write")},
        "root_sha256": M.digest(api.root), "hub_sha256": M.digest(api.hub),
        "root_members": ["existing"], "hub_members": ["clutch.mac"],
        "custody_path": "/fake/private/generated.json", "receipt_prefix": "/fake/private/receipt",
        "reservation_receipts": [{"topic": topic, "receipt": "offline-test-only", "acknowledged": True} for topic in ("AFC-600", "Clutch")]}


class TransportTests(unittest.TestCase):
    """Loopback tests for the curl transport behind API.request.

    A local HTTP server stands in for the Infisical API (BASE_URL is
    patched to it); no network and no real grant are involved.  The
    token below is synthetic and the server records only what the
    transport actually sent.
    """

    TOKEN = "st." + "t" * 40

    def setUp(self):
        import http.server
        import threading
        seen = self.seen = {}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _handle(self):
                length = int(self.headers.get("Content-Length") or 0)
                seen["method"] = self.command
                seen["path"] = self.path
                seen["authorization"] = self.headers.get("Authorization")
                seen["content_type"] = self.headers.get("Content-Type")
                seen["user_agent"] = self.headers.get("User-Agent")
                seen["body"] = self.rfile.read(length) if length else b""
                route = self.path.removeprefix("/api")
                if route == "/redirect":
                    self.send_response(302)
                    self.send_header("Location", "/ok")
                    self.end_headers()
                elif route == "/fail":
                    self.send_response(500)
                    self.end_headers()
                    self.wfile.write(b'{"error": "synthetic"}')
                elif route == "/big":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"pad": "' + b"x" * M.LIMIT + b'"}')
                elif route == "/created":
                    self.send_response(201)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"created": true}')
                else:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"ok": true}')

            do_GET = _handle
            do_POST = _handle
            do_PATCH = _handle

        self.server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = "http://127.0.0.1:%d/api" % self.server.server_address[1]
        self.api = object.__new__(M.API)
        self.api.manifest = {}
        self.api.tokens = {"root_read": self.TOKEN, "root_write": self.TOKEN}

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

    def request(self, *args, **kwargs):
        with patch.object(M, "BASE_URL", self.base):
            return self.api.request(*args, **kwargs)

    def test_get_200_json_round_trip(self):
        self.assertEqual(self.request("GET", "/ok", "root_read"), {"ok": True})
        self.assertEqual(self.seen["authorization"], "Bearer " + self.TOKEN)
        self.assertEqual(self.seen["content_type"], "application/json")
        self.assertTrue(self.seen["user_agent"])
        self.assertNotIn("urllib", self.seen["user_agent"])

    def test_post_with_body_round_trip(self):
        body = {"secretValue": "synthetic-value", "workspaceId": "fake-project"}
        self.assertEqual(self.request("POST", "/created", "root_write", body), {"created": True})
        self.assertEqual(self.seen["method"], "POST")
        self.assertEqual(json.loads(self.seen["body"]), body)
        self.assertEqual(self.seen["authorization"], "Bearer " + self.TOKEN)

    def test_token_never_in_argv_or_on_disk_and_ambient_config_disabled(self):
        import os
        import subprocess as real_subprocess
        captured = {}
        real_popen = real_subprocess.Popen

        def recording_popen(argv, *args, **kwargs):
            captured["argv"] = list(argv)
            config_path = argv[argv.index("--config") + 1]
            captured["config_path"] = config_path
            captured["config_is_file"] = os.path.isfile(config_path)
            return real_popen(argv, *args, **kwargs)

        with patch.object(M.subprocess, "Popen", recording_popen):
            self.assertEqual(self.request("GET", "/ok", "root_read"), {"ok": True})
        argv = captured["argv"]
        #  -q first: curl must not read an ambient ~/.curlrc.
        self.assertEqual(argv[1], "-q")
        #  The token reaches curl only through the pipe config: it is in
        #  no argv element, and the --config target is not a file on disk.
        self.assertFalse(any(self.TOKEN in element for element in argv))
        self.assertTrue(captured["config_path"].startswith("/dev/fd/"))
        self.assertFalse(captured["config_is_file"])

    def test_non_2xx_becomes_stop(self):
        with self.assertRaisesRegex(M.Stop, "read failed"):
            self.request("GET", "/fail", "root_read")
        with self.assertRaisesRegex(M.Stop, "write outcome unknown"):
            self.request("POST", "/fail", "root_write", {"secretValue": "synthetic"})

    def test_redirect_becomes_stop(self):
        with self.assertRaisesRegex(M.Stop, "read failed"):
            self.request("GET", "/redirect", "root_read")

    def test_oversize_becomes_stop(self):
        with self.assertRaisesRegex(M.Stop, "read failed"):
            self.request("GET", "/big", "root_read")


class ReceiverContractTests(unittest.TestCase):
    def test_receiver_capacity_matches_receiver(self):
        # Parity guard: the controller's RECEIVER_MAX_SOURCES must equal the
        # receiver's own .max(N) in parseReceiverSources.
        receiver = Path(__file__).with_name("otlp-receiver.mjs").read_text()
        import re
        match = re.search(r"\.min\(1\)\.max\((\d+)\)", receiver)
        self.assertIsNotNone(match, "receiver source-capacity bound not found")
        self.assertEqual(int(match.group(1)), M.RECEIVER_MAX_SOURCES)


class ControllerTests(unittest.TestCase):
    def run_controller(self, api, plan=None, factory=None):
        files = {}
        def write(path, value):
            if path in files:
                raise M.Stop("prior custody exists")
            files[path] = value
        values = iter(character * 43 for character in "abcd")
        result = M.execute(plan or manifest(api), api, writer=write, reader=files.__getitem__,
                           factory=factory or (lambda: next(values)))
        return result, files

    def test_complete_preserves_every_existing_member_and_separates_tokens(self):
        api = FakeAPI()
        result, files = self.run_controller(api)
        self.assertEqual(result["status"], "canonical_read_back")
        self.assertEqual(len(api.writes), 6)
        self.assertTrue(api.state["/"][M.ROOT_MAP].startswith(api.root + ","))
        sources = json.loads(api.state["/telemetry"][M.HUB_MAP])
        self.assertEqual(sources[0], json.loads(api.hub)[0])
        self.assertEqual([item["id"] for item in sources], ["clutch.mac", "kimi-code", "zcode"])
        for key in M.KEYS:
            self.assertIn(key, api.state["/"])
            self.assertNotIn(key, api.state["/telemetry"])
        self.assertEqual(len(set(json.loads(files["/fake/private/generated.json"]).values())), 4)
        self.assertFalse(result["mounted_config_changed"])
        self.assertFalse(result["restart_performed"])

    def test_changed_baseline_refuses_before_custody_and_remote_writes(self):
        api = FakeAPI()
        plan = manifest(api)
        plan["hub_sha256"] = "0" * 64
        with self.assertRaisesRegex(M.Stop, "baseline"):
            self.run_controller(api, plan)
        self.assertEqual(api.writes, [])

    def test_unacknowledged_reservation_refuses_before_credentials_or_generation(self):
        api = FakeAPI()
        plan = manifest(api)
        plan["reservation_receipts"][1]["acknowledged"] = False
        with self.assertRaisesRegex(M.Stop, "acknowledgment missing"):
            self.run_controller(api, plan)
        self.assertEqual(api.verify_count, 0)
        self.assertEqual(api.writes, [])

    def test_any_existing_requested_key_refuses_partial_run(self):
        for scope in ("/", "/telemetry"):
            api = FakeAPI()
            api.state[scope][M.KEYS[0]] = "previous"
            with self.assertRaisesRegex(M.Stop, "already exists"):
                self.run_controller(api)
            self.assertEqual(api.writes, [])

    def test_collision_refuses_before_remote_write(self):
        api = FakeAPI()
        with self.assertRaisesRegex(M.Stop, "collision"):
            self.run_controller(api, factory=lambda: "x" * 43)
        self.assertEqual(api.writes, [])

    def test_changed_reservation_stops_before_first_remote_write(self):
        api = FakeAPI()
        def mutate(current):
            if current.verify_count == 2:
                current.state["/telemetry"]["COMPETING_NAME"] = "value"
        api.before_verify = mutate
        with self.assertRaisesRegex(M.Stop, "compare-before-write"):
            self.run_controller(api)
        self.assertEqual(api.writes, [])

    def test_every_unknown_write_stops_without_retry_or_rollback(self):
        for index in range(6):
            api = FakeAPI()
            api.fail_step = index
            with self.assertRaisesRegex(M.Stop, "unknown"):
                self.run_controller(api)
            self.assertEqual(len(api.writes), index + 1)

    def test_every_bad_readback_stops_without_later_write(self):
        for index in range(6):
            api = FakeAPI()
            api.corrupt_step = index
            with self.assertRaisesRegex(M.Stop, "readback mismatch"):
                self.run_controller(api)
            self.assertEqual(len(api.writes), index + 1)

    def test_created_key_mutation_blocks_next_write(self):
        api = FakeAPI()
        def mutate(current):
            if current.verify_count == 3:
                current.state["/"][M.KEYS[0]] = "changed"
        api.before_verify = mutate
        with self.assertRaisesRegex(M.Stop, "created key changed"):
            self.run_controller(api)
        self.assertEqual(len(api.writes), 1)

    def test_duplicate_json_and_missing_clutch_refused(self):
        with self.assertRaisesRegex(M.Stop, "duplicate"):
            M.decode('{"id":1,"id":2}')
        with self.assertRaisesRegex(M.Stop, "clutch.mac"):
            M.maps("old:" + "r" * 43, "[]")

    def test_exclusive_private_custody_and_symlink_refusal(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "token")
            try:
                M.exclusive_write(path, "synthetic")
            except OSError as error:
                #  On macOS the temp prefix crosses the /var symlink, which the
                #  walker refuses by design.  Linux CI exercises the full path.
                prefix_symlink = any(Path(part).is_symlink() for part in ("/var", "/tmp"))
                if not (prefix_symlink and isinstance(error, (NotADirectoryError, OSError))):
                    raise
                self.skipTest(f"temp prefix crosses a symlinked component: {error}")
            self.assertEqual(M.private_read(path), "synthetic")
            with self.assertRaises(FileExistsError):
                M.exclusive_write(path, "replacement")
            link = Path(directory) / "link"
            link.symlink_to(path)
            with self.assertRaises(OSError):
                M.private_read(str(link))

    def test_exact_grant_scope_expiry_identity_and_permissions_are_enforced(self):
        plan = manifest(FakeAPI())
        for mutation in (lambda data: data.update(scopes=[{"environment": "prod", "secretPath": "/**"}]),
                         lambda data: data.update(permissions=["read", "write"]),
                         lambda data: data.update(id="other"),
                         lambda data: data.update(expiresAt="2000-01-01T00:00:00Z")):
            api = object.__new__(M.API)
            api.manifest = plan
            api.tokens = {key: "synthetic" for key in plan["grants"]}
            def request(method, path, key):
                spec = plan["grants"][key]
                data = {"id": spec["id"], "name": spec["name"], "expiresAt": spec["expiresAt"],
                        "projectId": plan["project"], "workspace": plan["project"],
                        "scopes": [{"environment": "prod", "secretPath": "/" if key.startswith("root") else "/telemetry"}],
                        "permissions": [key.split("_")[1]]}
                mutation(data)
                return data
            api.request = request
            with patch.object(M, "private_read", return_value="synthetic"):
                with self.assertRaisesRegex(M.Stop, "metadata mismatch"):
                    api.verify()

    def test_default_cli_plan_never_constructs_api_or_generates_tokens(self):
        with tempfile.TemporaryDirectory() as directory:
            plan = Path(directory) / "manifest.json"
            plan.write_text(json.dumps(manifest(FakeAPI())))
            with patch.object(M.sys, "argv", ["controller", "--manifest", str(plan)]), patch.object(M, "API") as api, patch.object(M, "execute") as execute, patch("builtins.print"):
                M.main()
                api.assert_not_called()
                execute.assert_not_called()

    def test_unreviewed_execute_does_not_consume_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            plan = Path(directory) / "manifest.json"
            plan.write_text(json.dumps(manifest(FakeAPI())))
            with patch.object(M.sys, "argv", ["controller", "--manifest", str(plan), "--execute"]), patch.object(M, "API") as api, patch("builtins.print"):
                with self.assertRaises(SystemExit):
                    M.main()
                api.assert_not_called()

    def test_exact_manifest_without_reservation_ack_does_not_consume_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "manifest.json"
            plan = manifest(FakeAPI())
            plan["reservation_receipts"][1]["acknowledged"] = False
            raw = json.dumps(plan)
            path.write_text(raw)
            with patch.object(M.sys, "argv", ["controller", "--manifest", str(path), "--execute", "--reviewed-manifest-sha256", M.digest(raw)]), patch.object(M, "API") as api, patch("builtins.print"):
                with self.assertRaises(SystemExit):
                    M.main()
                api.assert_not_called()


if __name__ == "__main__":
    unittest.main()
