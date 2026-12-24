#!/usr/bin/env python3
"""Verify the Usage Client and widget in the exact signed IPA being shipped."""

import hashlib
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import unicodedata
import zipfile
from functools import partial
from pathlib import Path

APP_ID = "com.simplewithus.usage.client.ios"
WIDGET_ID = f"{APP_ID}.widget"
GROUP = "group.com.simplewithus.usage"
GROUP_KEY = "com.apple.security.application-groups"


def run_plist(*args):
    return plistlib.loads(subprocess.run(args, capture_output=True, check=True).stdout)


class GateError(ValueError):
    """An error whose text can be shown in CI without printing signing inputs."""


def read_entitlements(decode, args):
    try:
        result = decode(*args)
    except (OSError, ValueError, plistlib.InvalidFileException, subprocess.CalledProcessError):
        return None
    return result if isinstance(result, dict) else None


def group_status(entitlements):
    if entitlements is None:
        return "unknown"
    groups = entitlements.get(GROUP_KEY)
    return "yes" if isinstance(groups, list) and GROUP in groups else "no"


def profile_ref(profile):
    uuid = profile.get("UUID") if profile is not None else None
    if not isinstance(uuid, str) or not re.fullmatch(
            r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", uuid):
        return "unknown"
    return hashlib.sha256(uuid.lower().encode("ascii")).hexdigest()[:16]


def check_bundle(bundle, executable, mobileprovision, bundle_id,
                 decode=run_plist, run=subprocess.run, report=None):
    verified = "no"
    ids_match = "unknown"
    signature = allowed = profile = None
    try:
        try:
            run(("/usr/bin/codesign", "--verify", "--strict", str(bundle)),
                capture_output=True, check=True)
        except (OSError, subprocess.CalledProcessError):
            raise GateError(f"{bundle_id}: code signature verification failed") from None
        verified = "yes"
        # Request XML explicitly; default DER display is not always a plist.
        signature = read_entitlements(decode, (
            "/usr/bin/codesign", "-d", "--entitlements", "-", "--xml", str(executable)))
        profile = read_entitlements(decode, (
            "/usr/bin/security", "cms", "-D", "-i", str(mobileprovision)))
        if profile is not None and isinstance(profile.get("Entitlements"), dict):
            allowed = profile["Entitlements"]
        if signature is None:
            raise GateError(f"{bundle_id}: could not read signed executable entitlements")
        if allowed is None:
            raise GateError(f"{bundle_id}: could not decode embedded provisioning profile entitlements")
        signed_id = signature.get("application-identifier")
        ids_match = "yes" if (isinstance(signed_id, str) and signed_id.endswith("." + bundle_id)
                              and allowed.get("application-identifier") == signed_id) else "no"
        if ids_match == "no":
            raise GateError(f"{bundle_id}: signature/profile do not authorize this bundle ID")
        for label, values in (("signature", signature), ("provisioning profile", allowed)):
            if group_status(values) != "yes":
                raise GateError(f"{bundle_id}: {label} does not contain {GROUP}")
    finally:
        if report is not None:
            report(f"Usage widget signing: {bundle_id} signature_verified={verified} "
                   f"app_id_match={ids_match} signature_group={group_status(signature)} "
                   f"profile_group={group_status(allowed)} profile_ref={profile_ref(profile)}")


def unique_member(index, name, bundle_id):
    entries = index.get(name, ())
    if len(entries) != 1 or entries[0].is_dir():
        leaf = name.rsplit("/", 1)[-1]
        raise GateError(f"{bundle_id}: expected one {leaf} in IPA, found {len(entries)}")
    return entries[0]


def read_info(package, index, bundle_path, bundle_id):
    member = unique_member(index, bundle_path + "/Info.plist", bundle_id)
    if member.file_size > 1024 * 1024:
        raise GateError(f"{bundle_id}: Info.plist exceeds 1 MiB")
    info = plistlib.loads(package.read(member))
    return info


def extract_app(package, index, app_path, root):
    # codesign verifies the bundle resource seal as well as the executable.
    # Never use archive paths as-is or let the archive create a symlink.
    planned = []
    seen = set()
    total_size = 0
    for name, entries in index.items():
        if not name.startswith(app_path + "/") or name == app_path + "/":
            continue
        parts = name[len(app_path) + 1:].removesuffix("/").split("/")
        key = unicodedata.normalize("NFD", "/".join(parts)).casefold()
        if (len(entries) != 1 or key in seen
                or any(part in ("", ".", "..") or "\\" in part for part in parts)):
            raise GateError(f"{APP_ID}: unsafe or duplicate IPA member path")
        member = entries[0]
        mode = member.external_attr >> 16
        if stat.S_IFMT(mode) not in (0, stat.S_IFDIR if member.is_dir() else stat.S_IFREG):
            raise GateError(f"{APP_ID}: unsupported IPA member type")
        total_size += member.file_size
        if member.file_size > 512 * 1024 * 1024 or total_size > 2 * 1024**3:
            raise GateError(f"{APP_ID}: IPA member or expanded bundle size limit exceeded")
        seen.add(key)
        planned.append((member, root.joinpath(*parts), mode))
    for member, destination, mode in planned:
        if member.is_dir():
            destination.mkdir(parents=True, exist_ok=True)
        else:
            destination.parent.mkdir(parents=True, exist_ok=True)
            with package.open(member) as source, destination.open("xb") as output:
                shutil.copyfileobj(source, output)
            destination.chmod(0o600 | (mode & 0o111))


def verify(ipa, check=check_bundle):
    with zipfile.ZipFile(ipa) as package, tempfile.TemporaryDirectory(prefix="um-widget-ipa-") as temp:
        index = {}
        for member in package.infolist():
            index.setdefault(member.filename, []).append(member)
        app_paths = [path.removesuffix("/Info.plist") for path in index
                     if re.fullmatch(r"Payload/[^/]+\.app/Info\.plist", path)]
        if len(app_paths) != 1:
            raise GateError(f"{APP_ID}: expected one Payload app, found {len(app_paths)}")
        app_path = app_paths[0]
        app_info = read_info(package, index, app_path, APP_ID)
        if app_info.get("CFBundleIdentifier") != APP_ID:
            raise GateError(f"{APP_ID}: Payload app has an unexpected bundle ID")
        widget_paths = [path.removesuffix("/Info.plist") for path in index
                        if re.fullmatch(re.escape(app_path) + r"/PlugIns/[^/]+\.appex/Info\.plist", path)]
        widgets = [(path, read_info(package, index, path, WIDGET_ID)) for path in widget_paths]
        matches = [(path, info) for path, info in widgets if info.get("CFBundleIdentifier") == WIDGET_ID]
        if len(matches) != 1:
            raise GateError(f"{WIDGET_ID}: expected one embedded widget, found {len(matches)}")
        bundles = []
        for bundle_id, (bundle_path, info) in zip((APP_ID, WIDGET_ID), [(app_path, app_info), matches[0]]):
            executable = info.get("CFBundleExecutable")
            if (not isinstance(executable, str) or not executable or "/" in executable
                    or "\\" in executable or executable in (".", "..")):
                raise GateError(f"{bundle_id}: invalid CFBundleExecutable")
            for name, limit in ((executable, 512 * 1024 * 1024),
                                ("embedded.mobileprovision", 4 * 1024 * 1024)):
                member = unique_member(index, bundle_path + "/" + name, bundle_id)
                if member.file_size > limit:
                    raise GateError(f"{bundle_id}: IPA member size limit exceeded")
            bundles.append((bundle_id, bundle_path, executable))

        root = Path(temp) / app_path.rsplit("/", 1)[-1]
        extract_app(package, index, app_path, root)
        failures = []
        for bundle_id, bundle_path, executable in bundles:
            bundle = root / bundle_path.removeprefix(app_path).lstrip("/")
            try:
                check(bundle, bundle / executable, bundle / "embedded.mobileprovision", bundle_id)
            except GateError as err:
                failures.append(str(err))
        if failures:
            raise GateError("; ".join(failures))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: verify-usage-widget-app-group.py path/to/UsageMonitor.ipa")
    try:
        verify(Path(sys.argv[1]), check=partial(check_bundle, report=lambda line: print(line, flush=True)))
    except GateError as err:
        sys.exit(f"Usage widget App Group check failed: {err}. Check the affected bundle and its signing profiles.")
    except (OSError, ValueError, plistlib.InvalidFileException, zipfile.BadZipFile):
        sys.exit("Usage widget App Group check failed: signed IPA could not be safely read.")
    print(f"Usage widget App Group check passed: {APP_ID} and {WIDGET_ID} share {GROUP} in the signed IPA.")
