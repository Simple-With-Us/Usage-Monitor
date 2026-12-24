import hashlib
import runpy
import stat
import tempfile
import unittest
from pathlib import Path
import subprocess
import zipfile
import plistlib

script = runpy.run_path(str(Path(__file__).with_name("verify-usage-widget-app-group.py")))
app_id, widget_id, group_key, group = [
    script[key] for key in ("APP_ID", "WIDGET_ID", "GROUP_KEY", "GROUP")
]


class SigningGateTests(unittest.TestCase):
    def sources(self, bundle_id):
        identity = "TEAM." + bundle_id
        return {
            "signature": {"application-identifier": identity, group_key: [group]},
            "profile": {"Entitlements": {"application-identifier": identity, group_key: [group]}},
        }

    def check(self, bundle_id, blobs):
        script["check_bundle"](Path("Bundle.app"), Path("executable"), Path("profile"), bundle_id,
                               decode=lambda *args: blobs["signature" if "codesign" in args[0] else "profile"],
                               run=lambda *args, **kwargs: None)

    def test_both_bundles_pass_with_matching_signature_and_profile(self):
        for bundle in (app_id, widget_id):
            self.check(bundle, self.sources(bundle))

    def test_signing_gate_requests_parseable_xml_for_both_signed_executables(self):
        for bundle_id in (app_id, widget_id):
            with self.subTest(bundle_id=bundle_id):
                blobs = self.sources(bundle_id)
                bundle = Path("Client.app" if bundle_id == app_id else "Widget.appex")
                executable = bundle / "SignedExecutable"
                profile = bundle / "embedded.mobileprovision"

                def decode(*command):
                    if command[0] == "/usr/bin/codesign":
                        self.assertEqual(command, (
                            "/usr/bin/codesign", "-d", "--entitlements", "-", "--xml", str(executable)
                        ))
                        return plistlib.loads(plistlib.dumps(blobs["signature"], fmt=plistlib.FMT_XML))
                    self.assertEqual(command, ("/usr/bin/security", "cms", "-D", "-i", str(profile)))
                    return blobs["profile"]

                script["check_bundle"](bundle, executable, profile, bundle_id,
                                       decode=decode, run=lambda *args, **kwargs: None)

    def test_profile_must_contain_the_same_group_even_with_good_signature(self):
        blobs = self.sources(app_id)
        blobs["profile"]["Entitlements"][group_key] = ["group.example.other"]
        with self.assertRaisesRegex(ValueError, "provisioning profile does not contain"):
            self.check(app_id, blobs)

    def test_widget_signature_must_request_the_group_even_with_good_profile(self):
        blobs = self.sources(widget_id)
        del blobs["signature"][group_key]
        with self.assertRaisesRegex(ValueError, "signature does not contain"):
            self.check(widget_id, blobs)

    def test_profile_cannot_be_for_a_different_bundle(self):
        blobs = self.sources(widget_id)
        blobs["profile"] = self.sources(app_id)["profile"]
        with self.assertRaisesRegex(ValueError, "do not authorize this bundle ID"):
            self.check(widget_id, blobs)

    def test_reject_invalid_signature_before_inspecting_entitlements(self):
        for suffix, bundle_id in (("app", app_id), ("appex", widget_id)):
            with self.subTest(bundle_id=bundle_id):
                bundle = Path("Bundle." + suffix)

                def reject(command, **kwargs):
                    self.assertEqual(command, ("/usr/bin/codesign", "--verify", "--strict", str(bundle)))
                    self.assertTrue(kwargs["check"])
                    raise subprocess.CalledProcessError(1, command)

                with self.assertRaisesRegex(ValueError, bundle_id + ": code signature verification failed"):
                    script["check_bundle"](
                        bundle, Path("executable"), Path("profile"), bundle_id, run=reject,
                        decode=lambda *args: self.fail("invalid signature reached entitlement display"),
                    )

    def test_signature_failure_redacts_codesign_stderr(self):
        reports = []

        def reject(command, **kwargs):
            raise subprocess.CalledProcessError(1, command, stderr=b"PRIVATE_STDERR_SENTINEL")

        with self.assertRaisesRegex(ValueError, "code signature verification failed") as failure:
            script["check_bundle"](
                Path("Bundle.app"), Path("executable"), Path("profile"), app_id, run=reject,
                decode=lambda *args: self.fail("invalid signature reached entitlement display"),
                report=reports.append,
            )
        self.assertNotIn("PRIVATE_STDERR_SENTINEL", str(failure.exception) + " ".join(reports))
        self.assertEqual(reports, [f"Usage widget signing: {app_id} signature_verified=no "
                                   "app_id_match=unknown signature_group=unknown "
                                   "profile_group=unknown profile_ref=unknown"])

    def test_first_bundle_failure_still_checks_widget_with_allowlisted_reports(self):
        app = self.sources(app_id)
        widget = self.sources(widget_id)
        uuid = "ABCD1234-4321-4321-4321-ABCD12344321"
        app["profile"]["UUID"] = uuid
        widget["profile"]["UUID"] = "PRIVATE_INVALID_UUID"
        app["profile"]["Name"] = "PRIVATE_PROFILE_NAME"
        app["profile"]["DeveloperCertificates"] = [b"PRIVATE_CERT_DATA"]
        app["signature"][group_key] = ["group.PRIVATE_UNRELATED"]
        reports = []
        seen = []

        def check(bundle, binary, profile, bundle_id):
            seen.append(bundle_id)
            blobs = app if bundle_id == app_id else widget
            script["check_bundle"](
                bundle, binary, profile, bundle_id,
                decode=lambda *args: blobs["signature" if "codesign" in args[0] else "profile"],
                run=lambda *args, **kwargs: None, report=reports.append,
            )

        with tempfile.TemporaryDirectory() as root:
            ipa = Path(root) / "test.ipa"
            self.make_ipa(ipa)
            with self.assertRaisesRegex(ValueError, app_id + ": signature does not contain") as failure:
                script["verify"](ipa, check=check)
            self.assertEqual(seen, [app_id, widget_id])
            ref = hashlib.sha256(uuid.lower().encode("ascii")).hexdigest()[:16]
            self.assertEqual(reports, [
                f"Usage widget signing: {app_id} signature_verified=yes app_id_match=yes "
                f"signature_group=no profile_group=yes profile_ref={ref}",
                f"Usage widget signing: {widget_id} signature_verified=yes app_id_match=yes "
                "signature_group=yes profile_group=yes profile_ref=unknown",
            ])
            transcript = str(failure.exception) + " ".join(reports)
            for secret in (uuid, "PRIVATE_", "TEAM." + app_id, "TEAM." + widget_id):
                self.assertNotIn(secret, transcript)

    def test_signature_decode_failure_still_checks_profile_without_printing_error(self):
        reports = []
        blobs = self.sources(app_id)

        def decode(*args):
            if "codesign" in args[0]:
                raise ValueError("PRIVATE_DECODE_ERROR")
            return blobs["profile"]

        with self.assertRaisesRegex(ValueError, "could not read signed executable entitlements") as failure:
            script["check_bundle"](
                Path("Bundle.app"), Path("executable"), Path("profile"), app_id,
                run=lambda *args, **kwargs: None, decode=decode, report=reports.append,
            )
        self.assertNotIn("PRIVATE_DECODE_ERROR", str(failure.exception))
        self.assertEqual(reports, [f"Usage widget signing: {app_id} signature_verified=yes "
                                   "app_id_match=unknown signature_group=unknown "
                                   "profile_group=yes profile_ref=unknown"])

    def test_both_gate_failures_keep_export_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            ipa = Path(root) / "test.ipa"
            self.make_ipa(ipa)

            def check(bundle, binary, profile, bundle_id):
                blobs = self.sources(bundle_id)
                target = blobs["signature"] if bundle_id == app_id else blobs["profile"]["Entitlements"]
                del target[group_key]
                self.check(bundle_id, blobs)

            with self.assertRaisesRegex(ValueError, "signature does not contain.*; .*provisioning profile does not contain"):
                script["verify"](ipa, check=check)

    def test_ipa_rejects_traversal_and_symlinks_before_verification(self):
        for name, mode in (("../outside", stat.S_IFREG), ("link", stat.S_IFLNK)):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as root:
                ipa = Path(root) / "test.ipa"
                self.make_ipa(ipa)
                with zipfile.ZipFile(ipa, "a") as package:
                    member = zipfile.ZipInfo("Payload/Test.app/" + name)
                    member.create_system = 3
                    member.external_attr = mode << 16
                    package.writestr(member, "ignored")
                with self.assertRaisesRegex(ValueError, "unsafe|unsupported"):
                    script["verify"](ipa, check=lambda *args: self.fail("unsafe package reached codesign"))

    def make_ipa(self, ipa, *, include_widget=True, include_widget_profile=True):
        with zipfile.ZipFile(ipa, "w") as package:
            app = "Payload/Test.app"
            bundles = [(app, app_id, True)]
            if include_widget:
                bundles.append((app + "/PlugIns/Test.appex", widget_id, include_widget_profile))
            for path, bundle, profile in bundles:
                package.writestr(path + "/Info.plist", plistlib.dumps({
                    "CFBundleIdentifier": bundle, "CFBundleExecutable": "WidgetTest"
                }))
                package.writestr(path + "/WidgetTest", bundle)
                if profile:
                    package.writestr(path + "/embedded.mobileprovision", "test-profile")

    def test_ipa_must_include_the_expected_signed_pair(self):
        with tempfile.TemporaryDirectory() as root:
            ipa = Path(root) / "test.ipa"
            seen = []

            def check(bundle, binary, profile, bundle_id):
                self.assertEqual(bundle.suffix, ".app" if bundle_id == app_id else ".appex")
                self.assertEqual(binary.parent, bundle)
                self.assertEqual(plistlib.loads((bundle / "Info.plist").read_bytes())["CFBundleIdentifier"], bundle_id)
                self.assertEqual(binary.read_text(), bundle_id)
                self.assertEqual(profile.read_text(), "test-profile")
                seen.append(bundle_id)

            self.make_ipa(ipa, include_widget=False)
            with self.assertRaisesRegex(ValueError, "expected one embedded widget, found 0"):
                script["verify"](ipa, check=check)
            self.make_ipa(ipa, include_widget_profile=False)
            with self.assertRaisesRegex(ValueError, "widget: expected one embedded.mobileprovision"):
                script["verify"](ipa, check=check)
            seen.clear()
            self.make_ipa(ipa)
            script["verify"](ipa, check=check)
            self.assertEqual(seen, [app_id, widget_id])


class ShipRoutingTests(unittest.TestCase):
    # Execute the actual export/upload tail with Apple tools replaced by
    # functions. It must neither upload an invalid IPA nor take Xcode's
    # integrated upload path for Usage Client, even on a manual ship.
    def route(self, app_key, mode, validation):
        path = Path(__file__).with_name("ship-testflight.sh")
        shell = path.read_text()
        upload_only = shell[shell.index("verify_usage_widget_ipa() {"):shell.index("# Optional XcodeGen regenerate")]
        shipping = shell[shell.index('EXPORT_PLIST_UPLOAD="${FLEET_DIR}/ExportOptions-appstore.plist"'):]
        with tempfile.TemporaryDirectory() as root:
            return subprocess.run(
                ["bash", "-c", r"""
set -eu
APP_KEY="$1"
MODE="$2"
VALIDATION="$3"
EXPORT_DIR="$4/out"
LOG_DIR="$4/logs"
AUTH_MODE=api_key
ASC_KEY_PATH=unused
ASC_KEY_ID=unused
ASC_ISSUER_ID=unused
FLEET_DIR=unused
ARCHIVE_PATH=unused
MARKETING=unused
BUILD_NUM=unused
BUNDLE_ID=unused
mkdir -p "$LOG_DIR"
ASC_AUTH_FLAGS=()
EXPORT_ONLY=0
UPLOAD_ONLY_IPA=
case "$MODE" in
  manual) UPLOAD_ONLY_IPA="$4/manual.ipa"; : > "$UPLOAD_ONLY_IPA" ;;
  export) EXPORT_ONLY=1 ;;
esac
die() { echo "STOP: $*"; exit 42; }
log() { echo "$*"; }
python3() { echo "VALIDATE: ${2##*/}"; [[ "$VALIDATION" == pass ]]; }
xcodebuild() {
  case "$*" in
    *ExportOptions-appstore.plist*) echo INTEGRATED_UPLOAD;;
    *) echo SIGNED_EXPORT; : > "$EXPORT_DIR/exported.ipa";;
  esac
}
xcrun() { echo "ALTOOL_UPLOAD: ${3##*/}"; }
load_secrets() { :; }
link_private_key() { :; }
release_archive_lock() { :; }
ensure_tf_ready() { :; }
assign_external_beta() { :; }
record_successful_ship() { :; }
""" + upload_only + shipping, "--", app_key, mode, validation, root],
                text=True, capture_output=True, timeout=10,
            )

    def test_bad_usage_ipa_never_reaches_uploader(self):
        for mode in ("normal", "manual", "export"):
            with self.subTest(mode=mode):
                result = self.route("usage", mode, "reject")
                self.assertEqual(result.returncode, 42, result.stderr)
                self.assertIn("VALIDATE:", result.stdout)
                self.assertNotIn("ALTOOL_UPLOAD", result.stdout)
                self.assertNotIn("INTEGRATED_UPLOAD", result.stdout)
                self.assertNotIn("Package ready", result.stdout)

    def test_usage_uploads_only_after_successful_ipa_check(self):
        result = self.route("usage", "normal", "pass")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertLess(result.stdout.index("SIGNED_EXPORT"), result.stdout.index("VALIDATE:"))
        self.assertLess(result.stdout.index("VALIDATE: exported.ipa"), result.stdout.index("ALTOOL_UPLOAD: exported.ipa"))
        self.assertNotIn("INTEGRATED_UPLOAD", result.stdout)
        self.assertIn("ALTOOL_UPLOAD: manual.ipa", self.route("usage", "manual", "pass").stdout)
        exported = self.route("usage", "export", "pass")
        self.assertEqual(exported.returncode, 0, exported.stderr)
        self.assertLess(exported.stdout.index("VALIDATE:"), exported.stdout.index("Package ready"))

    def test_local_keeps_previous_integrated_upload(self):
        result = self.route("usage-local", "normal", "reject")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("INTEGRATED_UPLOAD", result.stdout)
        self.assertNotIn("VALIDATE:", result.stdout)


if __name__ == "__main__":
    unittest.main()
