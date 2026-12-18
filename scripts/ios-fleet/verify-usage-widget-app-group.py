#!/usr/bin/env python3
"""Verify actual iOS archive signatures and provisioning for the widget pair."""
import plistlib
import subprocess
import sys
from pathlib import Path

APP_ID = "com.simplewithus.usage.client.ios"
WIDGET_ID = f"{APP_ID}.widget"
GROUP = "group.com.simplewithus.usage"
GROUP_KEY = "com.apple.security.application-groups"


def run_plist(*args):
    result = subprocess.run(args, capture_output=True, check=True)
    return plistlib.loads(result.stdout)


def check_bundle(bundle, bundle_id, decode=run_plist):
    prefix = f"{bundle_id}:"
    signature = decode("/usr/bin/codesign", "-d", "--entitlements", "-", str(bundle))
    profile = decode("/usr/bin/security", "cms", "-D", "-i",
                     str(bundle / "embedded.mobileprovision"))
    signed_id = signature.get("application-identifier", "")
    allowed = profile.get("Entitlements", {})
    if not signed_id.endswith("." + bundle_id) or allowed.get("application-identifier") != signed_id:
        raise ValueError(f"{prefix} signature/profile do not authorize this bundle ID")
    for label, values in (("signature", signature), ("provisioning profile", allowed)):
        groups = values.get(GROUP_KEY)
        if not isinstance(groups, list) or GROUP not in groups:
            raise ValueError(f"{prefix} {label} does not contain {GROUP}")


def find_bundle(directory, pattern, bundle_id):
    matches = []
    for path in sorted(directory.glob(pattern)):
        with (path / "Info.plist").open("rb") as file:
            if plistlib.load(file).get("CFBundleIdentifier") == bundle_id:
                matches.append(path)
    if len(matches) != 1:
        raise ValueError(f"{bundle_id}: expected one bundle, found {len(matches)}")
    return matches[0]


def verify(archive):
    app = find_bundle(archive / "Products" / "Applications", "*.app", APP_ID)
    widget = find_bundle(app / "PlugIns", "*.appex", WIDGET_ID)
    check_bundle(app, APP_ID)
    check_bundle(widget, WIDGET_ID)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: verify-usage-widget-app-group.py path/to/UsageMonitor.xcarchive")
    try:
        verify(Path(sys.argv[1]))
    except (OSError, ValueError, plistlib.InvalidFileException, subprocess.CalledProcessError) as err:
        # Do not print profile or signature contents into release logs.
        sys.exit(f"Usage widget App Group check failed: {err}. Verify both App IDs in Apple Developer and refresh their signing profiles.")
    print(f"Usage widget App Group check passed: {APP_ID} and {WIDGET_ID} share {GROUP} in archive signatures and profiles.")
