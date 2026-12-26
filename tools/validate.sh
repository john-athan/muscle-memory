#!/bin/sh
# Every check this extension has. Run it directly, through `oss check
# muscle-memory`, or from CI, which calls this file and nothing else, one part
# per job:
#   tools/validate.sh              both parts
#   tools/validate.sh extension    the extension itself
#   tools/validate.sh icons        the committed icons
#
# The checks every extension in the fleet shares live in tools/webext.mjs,
# which oss-kit owns; what is particular to this one is in webext.json and
# below.
set -eu
cd "$(dirname "$0")/.."

parts="${*:-extension icons}"
fail=0
step() { printf '\n== %s\n' "$1"; }

for part in $parts; do
  case "$part" in
    extension)
      # Also builds the store package and checks it against the store's own
      # limits, and that every file the manifest and the pages name is in it: a
      # path renamed in src/ but not in the manifest fails silently at load time
      # and is the one break a user cannot diagnose.
      node tools/webext.mjs validate || fail=1

      step "the tests"
      node --test test/ || fail=1
      ;;
    icons)
      # The PNGs are committed so that loading the extension runs nothing. That is only safe if they cannot drift
      # from the generator, so their pixels are compared with what it draws.
      step "the committed icons are what the generator produces"
      if node tools/icons.mjs --check; then echo "ok"; else fail=1; fi
      ;;
    *) echo "unknown part: $part (extension, icons)"; exit 2 ;;
  esac
done

if [ "$fail" -ne 0 ]; then printf '\nvalidate: FAILED\n'; exit 1; fi
printf '\nvalidate: everything passes\n'
