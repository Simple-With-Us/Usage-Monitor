#!/usr/bin/env python3
"""Verify the Usage Client and widget in the exact signed IPA being shipped."""

import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

APP_ID = "com.simplewithus.usage.client.ios"
WIDGET_ID = f"{APP_ID}.widget"
GROUP = "group.com.simplewithus.usage"
GROUP_KEY = "com.apple.security.application-groups"


def run_plist(*args):
    return plistlib.loads(subprocess.run(args, capture_output=True, check=True).stdout)


def check_bundle(executable, mobileprovision, bundle_id, decode=run_plist):
    prefix = f"{bundle_id}:"
    try:
        signature = decode("/usr/bin/codesign", "-d", "--entitlements", "-", str(executable))
    except (OSError, ValueError, plistlib.InvalidFileException, subprocess.CalledProcessError):
        raise ValueError(f"{prefix} could not read signed executable entitlements") from None
    try:
        profile = decode("/usr/bin/security", "cms", "-D", "-i", str(mobileprovision))
    except (OSError, ValueError, plistlib.InvalidFileException, subprocess.CalledProcessError):
        raise ValueError(f"{prefix} could not decode embedded provisioning profile") from None
    signed_id = signature.get("application-identifier", "")
    allowed = profile.get("Entitlements", {})
    if not signed_id.endswith("." + bundle_id) or allowed.get("application-identifier") != signed_id:
        raise ValueError(f"{prefix} signature/profile do not authorize this bundle ID")
    for label, values in (("signature", signature), ("provisioning profile", allowed)):
        groups = values.get(GROUP_KEY)
        if not isinstance(groups, list) or GROUP not in groups:
            raise ValueError(f"{prefix} {label} does not contain {GROUP}")


def unique_member(index, name, bundle_id):
    entries = index.get(name, ())
    if len(entries) != 1 or entries[0].is_dir():
        leaf = name.rsplit("/", 1)[-1]
        raise ValueError(f"{bundle_id}: expected one {leaf} in IPA, found {len(entries)}")
    return entries[0]


def read_info(package, index, bundle_path, bundle_id):
    member = unique_member(index, bundle_path + "/Info.plist", bundle_id)
    if member.file_size > 1024 * 1024:
        raise ValueError(f"{bundle_id}: Info.plist exceeds 1 MiB")
    info = plistlib.loads(package.read(member))
    return info


def verify(ipa, check=check_bundle):
    with zipfile.ZipFile(ipa) as package, tempfile.TemporaryDirectory(prefix="um-widget-ipa-") as temp:
        index = {}
        for member in package.infolist():
            index.setdefault(member.filename, []).append(member)
        app_paths = [path.removesuffix("/Info.plist") for path in index
                     if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", path)]
        if len(app_paths) != 1:
            raise ValueError(f"{APP_ID}: expected one Payload app, found {len(app_paths)}")
        app_path = app_paths[0]
        app_info = read_info(package, index, app_path, APP_ID)
        if app_info.get("CFBundleIdentifier") != APP_ID:
            raise ValueError(f"{APP_ID}: Payload app has an unexpected bundle ID")
        widget_paths = [path.removesuffix("/Info.plist") for path in index
                        if re.fullmatch(re.escape(app_path) + r"/PlugIns/[^/]+\.appex/Info\.plist", path)]
        widgets = [(path, read_info(package, index, path, WIDGET_ID)) for path in widget_paths]
        matches = [(path, info) for path, info in widgets if info.get("CFBundleIdentifier") == WIDGET_ID]
        if len(matches) != 1:
            raise ValueError(f"{WIDGET_ID}: expected one embedded widget, found {len(matches)}")
        for bundle_id, (bundle_path, info) in zip((APP_ID, WIDGET_ID), [(app_path, app_info), matches[0]]):
            executable = info.get("CFBundleExecutable")
            if not isinstance(executable, str) or not executable or "/" in executable or executable in (".", ".."):
                raise ValueError(f"{bundle_id}: invalid CFBundleExecutable")
            # Extract only the files inspected, into fixed private names.
            # Never trust path components from an input IPA to name files on disk.
            binary = Path(temp) / "executable"
            provisioning = Path(temp) / "embedded.mobileprovision"
            for name, destination, limit in (
                (executable, binary, 512 * 1024 * 1024),
                ("embedded.mobileprovision", provisioning, 4 * 1024 * 1024),
            ):
                member = unique_member(index, bundle_path + "/" + name, bundle_id)
                if member.file_size > limit:
                    raise ValueError(f"{bundle_id}: IPA member size limit exceeded")
                with package.open(member) as source, destination.open("wb") as output:
                    shutil.copyfileobj(source, output)
            check(binary, provisioning, bundle_id)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: verify-usage-widget-app-group.py path/to/UsageMonitor.ipa")
    try:
        verify(Path(sys.argv[1]))
    except (OSError, ValueError, plistlib.InvalidFileException, zipfile.BadZipFile) as err:
        sys.exit(f"Usage widget App Group check failed: {err}. Verify both App IDs in Apple Developer and refresh their signing profiles.")
    print(f"Usage widget App Group check passed: {APP_ID} and {WIDGET_ID} share {GROUP} in the signed IPA.")
