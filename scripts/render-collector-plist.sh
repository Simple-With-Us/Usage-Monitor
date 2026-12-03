#!/usr/bin/env bash
# Render an injector-driven collector LaunchAgent from its repo template
# (UM-1691).
#
# Usage: render-collector-plist.sh <template> <installed-plist> <collectors-home>
#
# The Mac's installed collector plists used to be hand-edited, and their
# collector-injector mode drifted: the installed ZCode and Kimi agents asked
# for mode "machine-identity" while collector-injector.mjs accepts only
# "service-token", so both collectors failed every 15 minutes with a one-line
# diagnostic nobody was watching for.  Rendering the plist from the template —
# with the mode read out of the injector source itself — makes that drift
# impossible: the mode in the installed plist always comes from the code that
# has to accept it.
#
# Operator-specific values are preserved from the installed plist, never
# invented: the node path and the custody-file path (ProgramArguments) and the
# telemetry hub endpoint (EnvironmentVariables).  If the template needs a
# value the installed plist does not carry, the render refuses (exit 2)
# instead of writing a plist that cannot run.
#
# Prints "rendered", "rendered (corrected injector mode <old> -> <new>)" or
# "already current".  Exits 2 only on bad usage or an unrenderable plist.
# Does not load or unload anything: the caller does.
set -euo pipefail

[[ $# -eq 3 && -f "$1" && -f "$2" ]] || { echo "usage: $0 <template> <installed-plist> <collectors-home>" >&2; exit 2; }
TEMPLATE="$1"
PLIST="$2"
DEST="$3"

# The injector is the source of truth for the mode: it is the code that
# rejects every other value.  Read the one mode it accepts out of its source
# so a future injector change moves the rendered plists with it.
INJECTOR="$(dirname "$TEMPLATE")/collector-injector.mjs"
[[ -f "$INJECTOR" ]] || { echo "error: collector-injector.mjs not found beside the template: $INJECTOR" >&2; exit 2; }
MODE="$(sed -n 's/.*mode !== "\([^"]*\)".*/\1/p' "$INJECTOR" | head -n 1)"
[[ -n "$MODE" ]] || { echo "error: could not read the supported injector mode from $INJECTOR" >&2; exit 2; }

# Every match below is scoped to the ProgramArguments array, like
# wire-quota-wrapper-plist.sh: a template's XML comment header can name the
# same scripts and paths, and a whole-file match would read the wrong values.
program_arguments() { sed -n '/<key>ProgramArguments<\/key>/,/<\/array>/p' "$1"; }

# Plist <string> values are XML text: the predefined entities stand for the
# real characters.  Values read out of a plist are decoded here and escaped
# exactly once when the render writes them back; reading the raw XML text
# instead escapes the escapes — an endpoint's "&amp;" came back as
# "&amp;amp;" in the file, so the parsed value kept a literal "&amp;" and
# every further render compounded it (UM-1691).  "&amp;" decodes last: in
# "&amp;lt;" the "&lt;" is data, not markup.
xml_unescape() {
  perl -pe 's/&lt;/</g; s/&gt;/>/g; s/&quot;/"/g; s/&apos;/\x27/g; s/&amp;/&/g'
}

arg_at() { # <plist> <index>: the decoded <string> at that index of ProgramArguments
  program_arguments "$1" | ARG_INDEX="$2" perl -ne 'if (/<string>([^<]*)<\/string>/) { print "$1\n" if $n == $ENV{ARG_INDEX}; $n++ }' | head -n 1 | xml_unescape
}

# ProgramArguments shape for an injector-driven agent:
#   0 node, 1 collector-injector.mjs, 2 profile, 3 mode, 4 custody file.
OLD_NODE="$(arg_at "$PLIST" 0)"
OLD_MODE="$(arg_at "$PLIST" 3)"
CUSTODY="$(arg_at "$PLIST" 4)"

NODE_BIN="$OLD_NODE"
if [[ "$NODE_BIN" != /* ]]; then NODE_BIN="$(command -v node || true)"; fi

if grep -q '/ABSOLUTE/PATH/TO/CUSTODY' "$TEMPLATE" && [[ "$CUSTODY" != /* ]]; then
  echo "error: $PLIST carries no absolute custody-file path to preserve; refusing to render a plist that cannot run" >&2
  exit 2
fi
if grep -q '/ABSOLUTE/PATH/TO/node' "$TEMPLATE" && [[ "$NODE_BIN" != /* ]]; then
  echo "error: no node path to render into $PLIST (none in the installed plist, none on PATH)" >&2
  exit 2
fi

HUB_URL=""
if grep -q 'TELEMETRY-HUB-HOST' "$TEMPLATE"; then
  # Preserve the endpoint verbatim — scheme and path included.  The bridge
  # permits plain HTTP for loopback and Tailscale endpoints, so rebuilding
  # the URL from a bare host would silently break those installs.
  HUB_URL="$(sed -n '/<key>COLLECTOR_TELEMETRY_HUB_ENDPOINT<\/key>/{n;s/.*<string>\([^<]*\)<\/string>.*/\1/p;}' "$PLIST" | head -n 1 | xml_unescape)"
  if [[ -z "$HUB_URL" ]]; then
    echo "error: $PLIST carries no COLLECTOR_TELEMETRY_HUB_ENDPOINT to preserve; refusing to render" >&2
    exit 2
  fi
fi

# Render into a copy of the installed plist (keeping its permissions), like
# wire-quota-wrapper-plist.sh: only replace the original once the render
# validates, so a bad render never leaves a half-written plist on disk.
TMP_PLIST="$(mktemp "${PLIST}.XXXXXX")"
trap 'rm -f "$TMP_PLIST"' EXIT
cp -p "$PLIST" "$TMP_PLIST"
cat "$TEMPLATE" > "$TMP_PLIST"

RENDER_NODE="$NODE_BIN" RENDER_DEST="$DEST" RENDER_CUSTODY="$CUSTODY" \
RENDER_HOME="$HOME" RENDER_HUB="$HUB_URL" RENDER_MODE="$MODE" perl -0pi -e '
  sub esc { my $v = shift; $v =~ s/&/&amp;/g; $v =~ s/</&lt;/g; return $v; }
  my $node = esc($ENV{RENDER_NODE});
  my $dest = esc($ENV{RENDER_DEST});
  my $custody = esc($ENV{RENDER_CUSTODY});
  my $home = esc($ENV{RENDER_HOME});
  my $hub = esc($ENV{RENDER_HUB});
  my $mode = esc($ENV{RENDER_MODE});
  s{/ABSOLUTE/PATH/TO/node}{$node}g;
  s{/ABSOLUTE/PATH/TO/COLLECTORS}{$dest}g;
  s{/ABSOLUTE/PATH/TO/CUSTODY\.json}{$custody}g;
  s{/ABSOLUTE/PATH/TO/HOME}{$home}g;
  s{https://TELEMETRY-HUB-HOST}{$hub}g;
  # Force the injector mode slot — the <string> after the profile, which
  # follows the injector path in ProgramArguments — to the mode the injector
  # accepts, whatever the template or a hand edit said.
  s{(<string>[^<]*collector-injector\.mjs</string>\s*<string>[^<]*</string>\s*<string>)[^<]*(</string>)}{$1 . $mode . $2}e;
' "$TMP_PLIST"

if grep -q '/ABSOLUTE/' "$TMP_PLIST" || grep -q 'TELEMETRY-HUB-HOST' "$TMP_PLIST"; then
  echo "error: rendering $TEMPLATE left placeholders behind; $PLIST left unchanged" >&2
  exit 2
fi
NEW_MODE="$(arg_at "$TMP_PLIST" 3)"
if [[ "$NEW_MODE" != "$MODE" ]]; then
  echo "error: rendered plist does not carry the injector mode \"$MODE\" (found \"$NEW_MODE\"); $PLIST left unchanged" >&2
  exit 2
fi
command -v plutil >/dev/null 2>&1 && plutil -lint "$TMP_PLIST" >/dev/null

if cmp -s "$TMP_PLIST" "$PLIST"; then
  echo "already current"
  exit 0
fi
mv "$TMP_PLIST" "$PLIST"
trap - EXIT
if [[ -n "$OLD_MODE" && "$OLD_MODE" != "$MODE" ]]; then
  echo "rendered (corrected injector mode $OLD_MODE -> $MODE)"
else
  echo "rendered"
fi
