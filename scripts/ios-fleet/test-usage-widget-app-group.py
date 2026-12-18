import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, call, patch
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
        script["check_bundle"](Path("test.appex"), bundle_id,
                               decode=lambda *args: blobs["signature" if "codesign" in args[0] else "profile"])

    def test_both_bundles_pass_with_matching_signature_and_profile(self):
        for bundle in (app_id, widget_id):
            self.check(bundle, self.sources(bundle))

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

    def test_archive_must_have_correct_embedded_extension(self):
        with tempfile.TemporaryDirectory() as root:
            archive = Path(root)
            app = archive / "Products/Applications/Test.app"
            app.mkdir(parents=True)
            (app / "Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier": app_id}))
            with self.assertRaisesRegex(ValueError, "widget: expected one bundle, found 0"):
                script["verify"](archive)
            widget = app / "PlugIns/Test.appex"
            widget.mkdir(parents=True)
            (widget / "Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier": widget_id}))
            check = Mock()
            with patch.dict(script["verify"].__globals__, {"check_bundle": check}):
                script["verify"](archive)
            self.assertEqual(check.call_args_list, [call(app, app_id),
                                                   call(widget, widget_id)])


if __name__ == "__main__":
    unittest.main()
