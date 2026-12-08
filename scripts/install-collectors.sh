#!/usr/bin/env bash
# Install the Mac collector scripts into a stable copy outside ~/Code.
#
# ~/Code/Usage-Monitor is the human integration tree: a daemon resets it, so a
# LaunchAgent that executes scripts from there breaks (or silently runs stale
# code) whenever the tree moves.  The collectors only need scripts/ plus the
# `zod` package, so this copies exactly that to
#
#   ${UM_COLLECTORS_HOME:-$HOME/apps/usage-monitor-collectors}
#     scripts/             collector entry points + scripts/lib, plus
#                          run-subscription-quota-collector.sh (UM-1616)
#     node_modules/zod     the only third-party import the collectors have
#     VERSION              git sha and install time
#
# Usage (from any Usage-Monitor checkout or lane that has the code to install):
#   scripts/install-collectors.sh            copy the files, print the plist diff
#   scripts/install-collectors.sh --plists   also point the installed LaunchAgents
#                                            at the copy and reload them
#
# --plists rewrites only the com.jays.*collector LaunchAgents that already exist
# in ~/Library/LaunchAgents and that still reference a Usage-Monitor checkout;
# it also repoints the Antigravity CLI statusLine hook.  Re-run this script
# after merging collector changes to refresh the copy.
#
# --plists also renders the injector-driven collector LaunchAgents (the ones
# whose templates run collector-injector.mjs, today ZCode, Kimi and Codex)
# from their repo templates via render-collector-plist.sh, with the injector
# mode read out of the injector source (UM-1691): an installed plist is a
# build artifact of the installer, not a hand edit, so its mode cannot drift.
# An installed agent that carries no custody path has not been migrated to
# the injector yet; it is skipped with a warning and left as it is, because
# the render refuses to invent an operator value and a refusal here would
# abort the installer and leave every other collector unrendered (UM-1692).
#
# --plists also runs the subscription-quota LaunchAgent through
# run-subscription-quota-collector.sh, which reads the Claude Code OAuth
# credential from the login Keychain and passes it to the collector (UM-1616).
# The first pass after that shows one macOS prompt: click Always Allow.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${UM_COLLECTORS_HOME:-$HOME/apps/usage-monitor-collectors}"
AGENTS_DIR="$HOME/Library/LaunchAgents"
APPLY_PLISTS=0
[[ "${1:-}" == "--plists" ]] && APPLY_PLISTS=1

case "$DEST" in
  "$HOME"/Code/*) echo "refusing to install into the ~/Code integration tree: $DEST" >&2; exit 2 ;;
esac

# Validate the entire existing graph before rsync can overwrite or delete it.
INSTALL_PREFLIGHT="$(node "$SRC/scripts/check-collector-install.mjs" "$SRC" "$DEST")"
read -r SHA ZOD_VERSION INSTALL_ZOD <<< "$INSTALL_PREFLIGHT"
if [[ ! "$SHA" =~ ^[a-f0-9]{40}$ || ! "$ZOD_VERSION" =~ ^[~^]?4\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ || ! "$INSTALL_ZOD" =~ ^[01]$ || "$INSTALL_PREFLIGHT" != "$SHA $ZOD_VERSION $INSTALL_ZOD" ]]; then
  echo "refusing to install: invalid collector preflight output" >&2
  exit 2
fi
# Syntax-check the SOURCE before anything is written to the install directory.  The
# preflight has already proved the source matches its tracked commit, so this is the
# last gate before the copy: a source that does not parse must never reach the
# install directory, where the LaunchAgents and the cron wrappers would run it.
for f in "$SRC"/scripts/*-collector.mjs; do
  node --check "$f"
done
node --check "$SRC/scripts/collector-injector.mjs"
bash -n "$SRC/scripts/run-subscription-quota-collector.sh"

mkdir -p "$DEST/scripts"

# Install the dependency before the copy.  A failed dependency install then leaves
# the install directory without a scripts tree, which the next preflight reads as a
# fresh target and retries, rather than leaving a copied tree with no VERSION.
if [[ "$INSTALL_ZOD" == 1 ]]; then
  printf '{"name":"usage-monitor-collectors","private":true,"type":"module"}\n' > "$DEST/package.json"
  # A failed dependency install must leave nothing behind that the next preflight
  # would refuse.  A partial node_modules and a partial lock file both read as an
  # existing dependency tree, and the preflight preserves either one, so leaving
  # them behind turns a transient network failure into a host that can never
  # install again.
  if ! (cd "$DEST" && npm install --omit=dev --no-audit --no-fund --silent "zod@${ZOD_VERSION}"); then
    rm -rf "$DEST/node_modules" "$DEST/package-lock.json" "$DEST/npm-shrinkwrap.json"
    echo "dependency install failed; the install directory was left clean for a retry" >&2
    exit 1
  fi
fi

# Entry points and shared libs only; no tests, iOS tooling, or deploy scripts.
rsync -a --delete --delete-excluded \
  --include='/lib/' --include='/lib/*.mjs' \
  --include='/telemetry-hub/' --include='/telemetry-hub/*.mjs' \
  --include='/*-collector.mjs' \
  --include='/collector-injector.mjs' \
  --include='/run-subscription-quota-collector.sh' \
  --include='/sync-mac-claude-transcripts.sh' \
  --include='/antigravity-statusline-telemetry.mjs' \
  --include='/prune-collector-sentry-outboxes.mjs' \
  --exclude='*' \
  "$SRC/scripts/" "$DEST/scripts/"

# Resolve the common bridge dependency graph against the installed copy, where the
# dependency is present.  A tree that does not load is not an installed state, so
# the version is recorded only after this passes.
node --input-type=module -e 'await import(process.argv[1]);' "$DEST/scripts/lib/collector-sentry-bridge.mjs"

# Record the installed version atomically.  An interrupted write that left a partial
# VERSION would make the baseline unverifiable, and every later install would refuse.
version_tmp="$(mktemp "$DEST/.VERSION.XXXXXX")"
printf 'sha=%s\ninstalled=%s\nsource=%s\n' "$SHA" "$(date -u +%FT%TZ)" "$SRC" > "$version_tmp"
chmod 644 "$version_tmp"
mv -f "$version_tmp" "$DEST/VERSION"
echo "installed $SHA -> $DEST"

[[ "$APPLY_PLISTS" == 1 ]] || { echo "LaunchAgents untouched (pass --plists to repoint them)."; exit 0; }

UID_N="$(id -u)"
for plist in "$AGENTS_DIR"/com.jays.*collector.plist; do
  [[ -f "$plist" ]] || continue
  label="$(basename "$plist" .plist)"
  if ! grep -q 'Usage-Monitor/scripts/' "$plist"; then
    echo "skip $label (not running from a Usage-Monitor checkout)"
    continue
  fi
  # Match any checkout path (…/Code/Usage-Monitor, a lane, …) before /scripts/.
  sed -i '' -E "s#/[^<]*/Usage-Monitor/scripts/#${DEST}/scripts/#g" "$plist"
  plutil -lint "$plist" >/dev/null
  launchctl bootout "gui/$UID_N/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$UID_N" "$plist"
  echo "repointed + reloaded $label"
done

# The installed plist's custody-file path:  ProgramArguments index 4, the
# fifth argument of an injector-driven agent.
custody_of() {
  sed -n '/<key>ProgramArguments<\/key>/,/<\/array>/p' "$1" | \
    ARG_INDEX=4 perl -ne 'if (/<string>([^<]*)<\/string>/) { print "$1\n" if $n == $ENV{ARG_INDEX}; $n++ }' | head -n 1
}

# Render the injector-driven collector LaunchAgents from their templates
# (UM-1691).  Hand-edited installed plists drifted once already: their
# injector mode said "machine-identity" while collector-injector.mjs accepts
# only the mode render-collector-plist.sh reads out of its source, so the
# ZCode and Kimi collectors failed every run.  Rendering from the template
# makes the installed plist a build artifact, not a hand edit.  Only agents
# that are already installed are rendered; the render preserves the operator
# values (node path, custody file, hub endpoint) from the installed plist
# and refuses loudly when it cannot, which aborts this installer.
for template in "$SRC"/scripts/com.jays.*.plist.example; do
  [[ -f "$template" ]] || continue
  grep -q 'collector-injector\.mjs' "$template" || continue
  label="$(basename "$template" .plist.example)"
  plist="$AGENTS_DIR/$label.plist"
  [[ -f "$plist" ]] || continue
  # The custody file is the one operator value the render cannot invent, so
  # an installed agent without one has not been migrated to the injector yet.
  # Skip it with a warning:  the render would refuse it, and this installer
  # aborts on a refusal, which would leave the other collectors unrendered.
  if [[ "$(custody_of "$plist")" != /* ]]; then
    echo "$label: not migrated to the injector yet (the installed plist carries no custody path); leaving it as-is"
    continue
  fi
  rendered="$("$SRC/scripts/render-collector-plist.sh" "$template" "$plist" "$DEST")"
  echo "$label: $rendered"
  # Reload when the plist changed — and also when the job is not loaded at
  # all.  A previous run can have rendered the plist and then had its
  # bootstrap fail transiently (launchctl exit 75): the plist on disk is
  # already current, so a retry that reloads only on change would print
  # "already current", exit 0 and leave the collector unloaded forever
  # (UM-1691).  A valid but unloaded job still needs its bootstrap.  The
  # probe only proves "not loaded" when launchd says the service is not
  # found (exit 113); any other probe failure — no GUI domain in an
  # SSH-only session, a transient launchd error — proves nothing, so warn
  # and skip instead of unloading a healthy collector on a guess.
  needs_reload=0
  if [[ "$rendered" == rendered* ]]; then
    needs_reload=1
  else
    probe_rc=0
    probe_out="$(launchctl print "gui/$UID_N/$label" 2>&1)" || probe_rc=$?
    if [[ $probe_rc -ne 0 ]]; then
      if [[ $probe_rc -eq 113 ]] || grep -qi 'could not find service' <<<"$probe_out"; then
        needs_reload=1
      else
        echo "warning: could not probe $label with launchctl print (exit $probe_rc); leaving it as-is" >&2
      fi
    fi
  fi
  if [[ "$needs_reload" == 1 ]]; then
    launchctl bootout "gui/$UID_N/$label" 2>/dev/null || true
    launchctl bootstrap "gui/$UID_N" "$plist"
    echo "reloaded $label"
  fi
done

# The collectors that refuse to guess an ingest endpoint (UM-1636/UM-1637)
# need the deployment's endpoint in their environment; they never hardcode a
# hostname.  The operator supplies the value; when it is missing, say so
# instead of leaving a job that fails every run.
for ENDPOINT_LABEL in "com.jays.claude-usage-collector" "com.jays.minimax-runtime-usage-collector"; do
  ENDPOINT_PLIST="$AGENTS_DIR/$ENDPOINT_LABEL.plist"
  [[ -f "$ENDPOINT_PLIST" ]] || continue
  if [[ -n "${USAGE_MONITOR_INGEST_URL:-}" ]]; then
    # PlistBuddy's "Set" fails when the key is absent and "Add" fails when it
    # is present, so try both: an absent key must not abort the installer.
    if ! /usr/libexec/PlistBuddy -c "Print :EnvironmentVariables" "$ENDPOINT_PLIST" >/dev/null 2>&1; then
      /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables dict" "$ENDPOINT_PLIST" >/dev/null 2>&1 || true
    fi
    wrote=1
    if ! /usr/libexec/PlistBuddy -c "Set :EnvironmentVariables:USAGE_MONITOR_INGEST_URL $USAGE_MONITOR_INGEST_URL" "$ENDPOINT_PLIST" >/dev/null 2>&1; then
      if ! /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:USAGE_MONITOR_INGEST_URL string $USAGE_MONITOR_INGEST_URL" "$ENDPOINT_PLIST" >/dev/null 2>&1; then
        wrote=0
      fi
    fi
    stored="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:USAGE_MONITOR_INGEST_URL' "$ENDPOINT_PLIST" 2>/dev/null || true)"
    if [[ "$wrote" == 1 && "$stored" == "$USAGE_MONITOR_INGEST_URL" ]]; then
      echo "set USAGE_MONITOR_INGEST_URL for $ENDPOINT_LABEL"
    else
      echo "error: could not set USAGE_MONITOR_INGEST_URL for $ENDPOINT_LABEL" >&2
    fi
  elif [[ -z "$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:USAGE_MONITOR_INGEST_URL' "$ENDPOINT_PLIST" 2>/dev/null)" ]]; then
    echo "warning: $ENDPOINT_LABEL has no USAGE_MONITOR_INGEST_URL; export it and re-run with --plists"
  fi
done

# subscription-quota LaunchAgent: run it through the Keychain wrapper.  The
# installed plist points at $DEST already, so the loop above skips it.
QUOTA_LABEL="com.jays.subscription-quota-collector"
QUOTA_PLIST="$AGENTS_DIR/$QUOTA_LABEL.plist"
if [[ -f "$QUOTA_PLIST" ]]; then
  wired="$("$SRC/scripts/wire-quota-wrapper-plist.sh" "$QUOTA_PLIST" "$DEST/scripts/run-subscription-quota-collector.sh")"
  if [[ "$wired" == "wired" ]]; then
    launchctl bootout "gui/$UID_N/$QUOTA_LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$UID_N" "$QUOTA_PLIST"
    echo "wired + reloaded $QUOTA_LABEL (click Always Allow on the Keychain prompt)"
  else
    echo "$QUOTA_LABEL: $wired"
  fi
fi

# agy statusLine hook (Antigravity CLI settings).
AGY_SETTINGS="$HOME/.gemini/antigravity-cli/settings.json"
if [[ -f "$AGY_SETTINGS" ]] && grep -q 'Usage-Monitor/scripts/antigravity-statusline-telemetry.mjs' "$AGY_SETTINGS"; then
  sed -i '' -E "s#/[^\" ]*/Usage-Monitor/scripts/antigravity-statusline-telemetry.mjs#${DEST}/scripts/antigravity-statusline-telemetry.mjs#g" "$AGY_SETTINGS"
  echo "repointed agy statusLine hook"
fi
