#!/usr/bin/env bash
# Offline checks for scripts/render-collector-plist.sh and the render step in
# scripts/install-collectors.sh (UM-1691).  Builds fixture LaunchAgents in a
# temp dir: never touches the real ~/Library/LaunchAgents, the network, or
# the real launchctl/node/rsync (the installer check stubs all three).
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
for label in zcode-usage-collector kimi-usage-collector codex-usage-collector; do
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

xml_decode() { # decode the predefined XML entities, as a plist parser does
  perl -pe 's/&lt;/</g; s/&gt;/>/g; s/&quot;/"/g; s/&apos;/\x27/g; s/&amp;/&/g'
}

endpoint_of() { # the hub endpoint value as a plist parser returns it
  sed -n '/<key>COLLECTOR_TELEMETRY_HUB_ENDPOINT<\/key>/{n;s/.*<string>\([^<]*\)<\/string>.*/\1/p;}' "$1" | head -n 1 | xml_decode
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

# 6. An endpoint whose query string needs XML escaping round-trips exactly
# (UM-1691): the installed plist stores it escaped, the render reads the
# decoded value and escapes exactly once on output, so a plist parser sees
# the configured URL and a second render changes nothing.
install_fixture zcode-usage-collector /Users/x/.secrets/zcode-custody.json service-token "$DEST"
P="$TMP/agents/com.jays.zcode-usage-collector.plist"
perl -0pi -e 's{https://hub\.example\.com}{http://127.0.0.1:4318/custom?a=1&amp;b=2}' "$P"
out="$(render zcode-usage-collector)"; rc=$?
[[ $rc -eq 0 ]] || fail "endpoint render exit $rc: $out"
grep -q '&amp;amp;' "$P" && fail "endpoint double-escaped in the rendered plist"
grep -q '<string>http://127.0.0.1:4318/custom?a=1&amp;b=2</string>' "$P" || fail "endpoint not escaped exactly once in the rendered plist"
[[ "$(endpoint_of "$P")" == 'http://127.0.0.1:4318/custom?a=1&b=2' ]] || fail "parsed endpoint differs from the configured one: $(endpoint_of "$P")"
before="$(cksum "$P")"
out="$(render zcode-usage-collector)"; rc=$?
[[ $rc -eq 0 && "$out" == 'already current' ]] || fail "endpoint render not idempotent: $out"
[[ "$(cksum "$P")" == "$before" ]] || fail "second endpoint render changed the plist"

# 7. Installer retry after a transient bootstrap failure (UM-1691): the
# first --plists run renders the drifted plist, bootout succeeds and the
# bootstrap exits 75, leaving the job unloaded with a current plist on disk.
# The retry must not stop at "already current" — it bootstraps the unloaded
# job — and a third run, current and loaded, leaves launchctl alone.
# launchctl, node and rsync are stubbed; loaded state lives on disk so the
# separate installer runs observe it.
STUBS="$TMP/stubs"
STATE7="$TMP/launchctl-state"
mkdir -p "$STUBS" "$STATE7"
cat > "$STUBS/launchctl" <<'STUB'
#!/usr/bin/env bash
state="${LAUNCHCTL_STUB_DIR:?}"
mkdir -p "$state"
echo "$*" >> "$state/calls.log"
case "$1" in
  bootout) rm -f "$state/loaded-${2##*/}"; exit 0 ;;
  bootstrap)
    label="$(basename "$3" .plist)"
    if [[ -f "$state/fail-once-$label" ]]; then rm -f "$state/fail-once-$label"; exit 75; fi
    touch "$state/loaded-$label"; exit 0 ;;
  print)
    label="${2##*/}"
    if [[ -f "$state/probe-error-$label" ]]; then echo "stub launchctl: domain unavailable" >&2; exit 37; fi
    [[ -f "$state/loaded-$label" ]] && exit 0; exit 113 ;;
  *) echo "stub launchctl: unexpected args: $*" >&2; exit 2 ;;
esac
STUB
cat > "$STUBS/node" <<'STUB'
#!/usr/bin/env bash
for a in "$@"; do
  case "$a" in
    *check-collector-install.mjs) echo "0123456789abcdef0123456789abcdef01234567 4.0.0 0"; exit 0 ;;
  esac
done
exit 0
STUB
cat > "$STUBS/rsync" <<'STUB'
#!/usr/bin/env bash
args=("$@")
dest="${args[$((${#args[@]}-1))]}"
src="${args[$((${#args[@]}-2))]}"
mkdir -p "$dest"
cp -a "$src"/. "$dest"/
exit 0
STUB
printf '#!/usr/bin/env bash\nexit 0\n' > "$STUBS/plutil"
chmod +x "$STUBS/launchctl" "$STUBS/node" "$STUBS/rsync" "$STUBS/plutil"

FIXHOME="$TMP/home"
DEST7="$TMP/dest"
mkdir -p "$FIXHOME/Library/LaunchAgents"
sed -e 's#/ABSOLUTE/PATH/TO/node#/opt/homebrew/bin/node#' \
    -e "s#/ABSOLUTE/PATH/TO/COLLECTORS#$DEST7#" \
    -e "s#/ABSOLUTE/PATH/TO/CUSTODY.json#$FIXHOME/custody/zcode-custody.json#" \
    -e "s#/ABSOLUTE/PATH/TO/HOME#$FIXHOME#" \
    -e 's#TELEMETRY-HUB-HOST#hub.example.com#' \
    -e 's#<string>service-token</string>#<string>machine-identity</string>#' \
    "$SCRIPTS/com.jays.zcode-usage-collector.plist.example" > "$FIXHOME/Library/LaunchAgents/com.jays.zcode-usage-collector.plist"
touch "$STATE7/fail-once-com.jays.zcode-usage-collector"

run_installer() {
  HOME="$FIXHOME" UM_COLLECTORS_HOME="$DEST7" LAUNCHCTL_STUB_DIR="$STATE7" \
  PATH="$STUBS:$PATH" bash "$INSTALL" --plists 2>&1
}
bootstraps() { grep -c '^bootstrap ' "$STATE7/calls.log" 2>/dev/null || true; }

out="$(run_installer)"; rc=$?
[[ $rc -eq 75 ]] || fail "first installer run should exit 75 on the transient bootstrap failure, got $rc: $out"
[[ "$(mode_of "$FIXHOME/Library/LaunchAgents/com.jays.zcode-usage-collector.plist")" == 'service-token' ]] || fail "first run did not render the drifted plist"
[[ ! -f "$STATE7/loaded-com.jays.zcode-usage-collector" ]] || fail "job loaded despite the failed bootstrap"
[[ "$(bootstraps)" == 1 ]] || fail "expected 1 bootstrap attempt after run 1, got $(bootstraps)"

out="$(run_installer)"; rc=$?
[[ $rc -eq 0 ]] || fail "installer retry exit $rc: $out"
grep -q 'com.jays.zcode-usage-collector: already current' <<<"$out" || fail "retry render not 'already current': $out"
grep -q 'reloaded com.jays.zcode-usage-collector' <<<"$out" || fail "retry did not reload the unloaded job: $out"
[[ -f "$STATE7/loaded-com.jays.zcode-usage-collector" ]] || fail "job still unloaded after the retry"
[[ "$(bootstraps)" == 2 ]] || fail "expected 2 bootstrap attempts after the retry, got $(bootstraps)"

out="$(run_installer)"; rc=$?
[[ $rc -eq 0 ]] || fail "third installer run exit $rc: $out"
[[ "$(bootstraps)" == 2 ]] || fail "current + loaded job was bootstrapped again"

# A probe failure that is not "service not found" (no GUI domain, a
# transient launchd error) proves nothing about the job: the installer warns
# and skips the reload instead of bootstrapping on a guess.
touch "$STATE7/probe-error-com.jays.zcode-usage-collector"
out="$(run_installer)"; rc=$?
[[ $rc -eq 0 ]] || fail "probe-error run exit $rc: $out"
grep -q 'warning: could not probe com.jays.zcode-usage-collector' <<<"$out" || fail "probe error not warned about: $out"
[[ "$(bootstraps)" == 2 ]] || fail "probe error triggered a bootstrap"
rm -f "$STATE7/probe-error-com.jays.zcode-usage-collector"

# 8. An agent whose installed plist carries no custody path has not been
# migrated to the injector yet (UM-1692):  the installer must skip it with a
# warning and carry on.  The render refuses such a plist because it never
# invents an operator value, and the installer aborts on a refusal, which
# would leave every other collector unrendered.
FIXHOME8="$TMP/home8"
DEST8="$TMP/dest8"
mkdir -p "$FIXHOME8/Library/LaunchAgents"
sed -e 's#/ABSOLUTE/PATH/TO/node#/opt/homebrew/bin/node#' \
    -e "s#/ABSOLUTE/PATH/TO/COLLECTORS#$DEST8#" \
    -e "s#/ABSOLUTE/PATH/TO/CUSTODY.json#$FIXHOME8/custody/codex-custody.json#" \
    -e "s#/ABSOLUTE/PATH/TO/HOME#$FIXHOME8#" \
    -e 's#TELEMETRY-HUB-HOST#hub.example.com#' \
    "$SCRIPTS/com.jays.codex-usage-collector.plist.example" > "$FIXHOME8/Library/LaunchAgents/com.jays.codex-usage-collector.plist"
perl -0pi -e 's{\s*<string>[^<]*codex-custody\.json</string>}' "$FIXHOME8/Library/LaunchAgents/com.jays.codex-usage-collector.plist"
before8="$(cksum "$FIXHOME8/Library/LaunchAgents/com.jays.codex-usage-collector.plist")"
out="$(HOME="$FIXHOME8" UM_COLLECTORS_HOME="$DEST8" LAUNCHCTL_STUB_DIR="$STATE7" PATH="$STUBS:$PATH" bash "$INSTALL" --plists 2>&1)"; rc=$?
[[ $rc -eq 0 ]] || fail "un-migrated agent installer exit $rc: $out"
grep -q 'com.jays.codex-usage-collector: not migrated to the injector yet' <<<"$out" || fail "un-migrated agent not skipped with a warning: $out"
[[ "$(cksum "$FIXHOME8/Library/LaunchAgents/com.jays.codex-usage-collector.plist")" == "$before8" ]] || fail "un-migrated agent plist was modified"

# 9. The codex agent (UM-1692).  Its installed plist carries the shared hub
# token map inline, which gives the codex collector every other consumer's
# credential too.  The rendered agent must drop that map — the codex consumer
# gets its own named grant through the injector — and must keep the operator's
# custody path and hub endpoint verbatim.
install_fixture codex-usage-collector /Users/x/.config/usage-monitor/um-telemetry-custody.json service-token "$DEST"
perl -0pi -e 's{https://hub\.example\.com}{http://100.69.77.26:4318}' "$TMP/agents/com.jays.codex-usage-collector.plist"
perl -0pi -e 's{(<key>EnvironmentVariables</key>\s*<dict>)}{$1\n\t<key>COLLECTOR_TELEMETRY_HUB_TOKENS_JSON</key>\n\t<string>{"openai-codex":"sentinel-token"}</string>}' "$TMP/agents/com.jays.codex-usage-collector.plist"
out="$(render codex-usage-collector)"; rc=$?
[[ $rc -eq 0 && "$out" == 'rendered' ]] || fail "codex render: $out"
P8="$TMP/agents/com.jays.codex-usage-collector.plist"
grep -q 'TOKENS_JSON' "$P8" && fail "rendered codex plist still carries the shared hub token map"
grep -q '<string>codex</string>' "$P8" || fail "codex profile not rendered"
grep -q "<string>$DEST/scripts/collector-injector.mjs</string>" "$P8" || fail "codex injector path not rendered at the collectors home"
grep -q '<string>/Users/x/.config/usage-monitor/um-telemetry-custody.json</string>' "$P8" || fail "codex custody path not preserved"
grep -q '<string>http://100.69.77.26:4318</string>' "$P8" || fail "codex hub endpoint not preserved"
[[ "$(mode_of "$P8")" == 'service-token' ]] || fail "codex rendered mode wrong"
if command -v plutil >/dev/null 2>&1; then plutil -lint "$P8" >/dev/null || fail "rendered codex plist invalid"; fi

printf 'ok  collector plist render offline checks\n' 
