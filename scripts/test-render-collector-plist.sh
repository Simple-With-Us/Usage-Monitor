#!/usr/bin/env bash
# Offline checks for scripts/render-collector-plist.sh and the render step in
# scripts/install-collectors.sh (UM-1691).  Builds fixture LaunchAgents in a
# temp dir: never touches ~/Library/LaunchAgents, launchctl or the network.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RENDER="$ROOT/scripts/render-collector-plist.sh"
INSTALL="$ROOT/scripts/install-collectors.sh"
SCRIPTS="$ROOT/scripts"

fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

bash -n "$RENDER" || fail "bash -n render script"
bash -n "$INSTALL" || fail "bash -n installer"
grep -q 'render-collector-plist\.sh' "$INSTALL" || fail "installer does not render the collector LaunchAgents"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/scripts" "$TMP/agents"
# The render reads the injector and the templates from one scripts dir.
cp "$SCRIPTS/collector-injector.mjs" "$TMP/scripts/"
for label in zcode-usage-collector kimi-usage-collector; do
  cp "$SCRIPTS/com.jays.$label.plist.example" "$TMP/scripts/"
done
DEST="/Users/x/apps/usage-monitor-collectors"

install_fixture() { # <label> <custody> <mode> <collectors-path>: a hand-edited installed plist
  sed -e 's#/ABSOLUTE/PATH/TO/node#/opt/homebrew/bin/node#' \
      -e "s#/ABSOLUTE/PATH/TO/COLLECTORS#$4#" \
      -e "s#/ABSOLUTE/PATH/TO/CUSTODY.json#$2#" \
      -e 's#/ABSOLUTE/PATH/TO/HOME#/Users/x#' \
      -e 's#TELEMETRY-HUB-HOST#hub.example.com#' \
      -e "s#<string>service-token</string>#<string>$3</string>#" \
      "$TMP/scripts/com.jays.$1.plist.example" > "$TMP/agents/com.jays.$1.plist"
}

mode_of() { # the injector mode slot: ProgramArguments index 3
  sed -n '/<key>ProgramArguments<\/key>/,/<\/array>/p' "$1" | perl -ne 'if (/<string>([^<]*)<\/string>/) { print "$1\n" if $n == 3; $n++ }'
}

render() { # <label>
  HOME=/Users/x bash "$RENDER" "$TMP/scripts/com.jays.$1.plist.example" "$TMP/agents/com.jays.$1.plist" "$DEST"
}

# 1. The drift that motivated UM-1691: the installed plist asks the injector
# for "machine-identity", which it has never accepted.
install_fixture zcode-usage-collector /Users/x/.secrets/zcode-custody.json machine-identity "$DEST"
out="$(render zcode-usage-collector)"; rc=$?
[[ $rc -eq 0 ]] || fail "drift render exit $rc"
[[ "$out" == 'rendered (corrected injector mode machine-identity -> service-token)' ]] || fail "drift not corrected: $out"
P="$TMP/agents/com.jays.zcode-usage-collector.plist"
[[ "$(mode_of "$P")" == 'service-token' ]] || fail "rendered mode is not the injector's service-token"
grep -q 'machine-identity' "$P" && fail "rendered plist still asks for machine-identity"
grep -q '/ABSOLUTE/' "$P" && fail "rendered plist still has placeholders"
grep -q '<string>/Users/x/.secrets/zcode-custody.json</string>' "$P" || fail "custody path not preserved"
grep -q "<string>$DEST/scripts/collector-injector.mjs</string>" "$P" || fail "injector path not rendered at the collectors home"
grep -q '<string>https://hub.example.com</string>' "$P" || fail "hub endpoint not preserved"
if command -v plutil >/dev/null 2>&1; then plutil -lint "$P" >/dev/null || fail "rendered plist invalid"; fi

# 2. Idempotent: rendering a current plist changes nothing.
out="$(render zcode-usage-collector)"; rc=$?
[[ $rc -eq 0 && "$out" == 'already current' ]] || fail "render not idempotent: $out"

# 3. Kimi with the right mode but a stale checkout path is re-rendered onto
# the detached collectors home.  Its hub endpoint is plain HTTP (a loopback
# bridge endpoint): the render must preserve the endpoint verbatim, scheme
# included, not rebuild it as https from a bare host.
install_fixture kimi-usage-collector /Users/x/.secrets/kimi-custody.json service-token /Users/x/Code/Usage-Monitor
perl -0pi -e 's{https://hub\.example\.com}{http://127.0.0.1:8787}' "$TMP/agents/com.jays.kimi-usage-collector.plist"
out="$(render kimi-usage-collector)"; rc=$?
[[ $rc -eq 0 && "$out" == 'rendered' ]] || fail "kimi render: $out"
grep -q "<string>$DEST/scripts/collector-injector.mjs</string>" "$TMP/agents/com.jays.kimi-usage-collector.plist" || fail "kimi injector path not re-rendered at the collectors home"
[[ "$(mode_of "$TMP/agents/com.jays.kimi-usage-collector.plist")" == 'service-token' ]] || fail "kimi rendered mode wrong"
grep -q '<string>http://127.0.0.1:8787</string>' "$TMP/agents/com.jays.kimi-usage-collector.plist" || fail "plain-HTTP hub endpoint not preserved verbatim"

# 4. An installed plist with no custody path to preserve is refused loudly
# and left byte-identical: a render must never invent operator values.
perl -0pi -e 's{\s*<string>/Users/x/\.secrets/zcode-custody\.json</string>}' "$P"
before="$(cksum "$P")"
out="$(render zcode-usage-collector 2>&1)"; rc=$?
[[ $rc -eq 2 ]] || fail "custody-less render should exit 2, got $rc"
grep -q 'refusing to render' <<<"$out" || fail "custody-less refusal is not loud: $out"
[[ "$(cksum "$P")" == "$before" ]] || fail "refused render modified the plist"

# 5. Bad usage is a loud refusal too.
bash "$RENDER" "$TMP/scripts/com.jays.zcode-usage-collector.plist.example" >/dev/null 2>&1; rc=$?
[[ $rc -eq 2 ]] || fail "bad usage should exit 2, got $rc"

printf 'ok  collector plist render offline checks\n'
