#!/usr/bin/env python3
"""Carry Client target entitlements in the archive until Xcode signs the App Store IPA."""

import plistlib
import subprocess
import sys
from pathlib import Path
from xml.parsers.expat import ExpatError

APP_ID = "com.simplewithus.usage.client.ios"
WIDGET_ID = f"{APP_ID}.widget"
GROUP_KEY = "com.apple.security.application-groups"
GROUP = "group.com.simplewithus.usage"


class ArchiveError(ValueError):
    """Allowlisted diagnostic safe to report in the release job."""


def read_plist(path):
    with path.open("rb") as stream:
        return plistlib.load(stream)


def expected_bundle(paths, bundle_id):
    candidates = list(paths)
    if len(candidates) != 1 or not candidates[0].is_dir() or candidates[0].is_symlink():
        raise ArchiveError(f"{bundle_id}: expected exactly one archive bundle")
    bundle = candidates[0]
    info = read_plist(bundle / "Info.plist")
    if info.get("CFBundleIdentifier") != bundle_id:
        raise ArchiveError(f"{bundle_id}: archive bundle ID does not match")
    name = info.get("CFBundleExecutable")
    if not isinstance(name, str) or not name or Path(name).name != name:
        raise ArchiveError(f"{bundle_id}: invalid archive executable name")
    executable = bundle / name
    if not executable.is_file() or executable.is_symlink():
        raise ArchiveError(f"{bundle_id}: missing regular archive executable")
    return bundle, executable


def contains_group(plist):
    groups = plist.get(GROUP_KEY) if isinstance(plist, dict) else None
    return isinstance(groups, list) and GROUP in groups


def framework_code(bundle):
    directory = bundle / "Frameworks"
    if directory.is_symlink():
        raise ArchiveError("unexpected Frameworks symlink in Client archive")
    if not directory.exists():
        return []
    result = []
    for path in sorted(directory.iterdir()):
        is_framework = path.suffix == ".framework" and path.is_dir()
        is_dylib = path.suffix == ".dylib" and path.is_file()
        if path.is_symlink() or not (is_framework or is_dylib):
            raise ArchiveError("unexpected item in Client archive Frameworks")
        result.append(path)
    return result


def preserve(archive, project_dir, run=subprocess.run):
    apps_dir = archive / "Products" / "Applications"
    app, app_executable = expected_bundle(apps_dir.glob("*.app"), APP_ID)
    plugins = app / "PlugIns"
    if plugins.is_symlink():
        raise ArchiveError(f"{WIDGET_ID}: unexpected PlugIns symlink in Client archive")
    widget, widget_executable = expected_bundle(plugins.glob("*.appex"), WIDGET_ID)
    targets = (
        (widget, widget_executable, WIDGET_ID, project_dir / "UsageMonitorWidget/UsageMonitorWidget.entitlements"),
        (app, app_executable, APP_ID, project_dir / "App/Resources/UsageMonitor.entitlements"),
    )
    # Validate both targets and their requested groups before signing anything.
    for _, _, bundle_id, entitlements in targets:
        if not contains_group(read_plist(entitlements)):
            raise ArchiveError(f"{bundle_id}: Release source does not request the App Group")
    nested = [item for bundle, _, _, _ in targets for item in framework_code(bundle)]

    def codesign(step, *args):
        try:
            return run(("/usr/bin/codesign", *args), capture_output=True, check=True).stdout
        except (OSError, subprocess.CalledProcessError):
            raise ArchiveError(f"archive codesign failed during {step}") from None

    # The archive is a transient entitlement carrier, not the deliverable.
    # Sign nested code first, then the widget, then the app. Xcode still applies
    # the Apple distribution signature and profile (including the APNs
    # environment) at export; the existing signed IPA gate remains mandatory.
    sign_flags = ("--force", "--sign", "-", "--timestamp=none")
    for item in nested:
        codesign("nested-code signing", *sign_flags, str(item))
    for bundle, executable, bundle_id, entitlements in targets:
        codesign(f"{bundle_id} signing", *sign_flags, "--entitlements", str(entitlements), str(bundle))
        codesign(f"{bundle_id} verification", "--verify", "--strict", str(bundle))
        signed = codesign(f"{bundle_id} entitlement readback", "-d", "--entitlements", "-", "--xml", str(executable))
        if not contains_group(plistlib.loads(signed)):
            raise ArchiveError(f"{bundle_id}: archive signature does not carry the App Group")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: preserve-usage-client-archive-entitlements.py ARCHIVE PROJECT_DIR")
    try:
        preserve(Path(sys.argv[1]), Path(sys.argv[2]))
    except ArchiveError as err:
        sys.exit(f"Usage Client archive entitlement carry failed: {err}")
    except (OSError, ValueError, AttributeError, ExpatError, plistlib.InvalidFileException):
        sys.exit("Usage Client archive entitlement carry failed: could not read or sign the expected bundles")
    print("Usage Client archive entitlement carry passed: App Group verified on app and widget before export")
