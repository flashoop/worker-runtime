#!/bin/bash
# Checks a built worker-runtime image (container or VM), as the unprivileged worker user:
#   1. architecture and user;
#   2. Bun, Claude Code and every CLI tool against the sha256 and version in the image manifest;
#   3. every wordlist against its sha256, the nuclei templates present;
# Prints one line per check and exits non-zero if any failed. Never prints a secret's value.
# A consumer that mounts its own skill tree adds its own checks on top.
set -uo pipefail

MANIFEST="${WORKER_RUNTIME_MANIFEST:-/etc/worker-runtime-image.json}"
IMAGE_DIR="${IMAGE_DIR:-/opt/worker-runtime-image}"
TOOLS_BIN="${TOOLS_BIN:-/opt/tools/bin}"
WORDLISTS_DIR="${WORDLISTS_DIR:-/opt/wordlists}"

fails=0
pass() { printf 'PASS  %s\n' "$*"; }
fail() {
  printf 'FAIL  %s\n' "$*"
  fails=$((fails + 1))
}
skip() { printf 'SKIP  %s\n' "$*"; }
# Reads one value from the manifest: m <python expression on d>
m() { python3 -I -c 'import json, sys; d = json.load(open(sys.argv[1])); print(eval(sys.argv[2]))' "$MANIFEST" "$1"; }
sha() { sha256sum "$1" | cut -d' ' -f1; }

# 1. Architecture, user, manifest.
[ "$(uname -m)" = x86_64 ] && pass "arch x86_64" || fail "arch is $(uname -m), expected x86_64"
[ "$(id -un)" = lab ] && pass "running as lab" || fail "running as $(id -un), expected lab"
if [ ! -r "$MANIFEST" ]; then
  fail "manifest $MANIFEST missing"
  echo "1 or more checks failed"
  exit 1
fi
pass "manifest: image v$(m 'd["imageVersion"]'), targetEnv $(m 'd["targetEnv"]'), built $(m 'd["builtAt"]')"

# 2. Programs: checksum and version.
check_prog() { # label, path, expected sha, expected version, version command...
  local label="$1" path="$2" want_sha="$3" want_ver="$4"
  shift 4
  if [ ! -x "$path" ]; then
    fail "$label: $path missing"
    return
  fi
  [ "$(sha "$path")" = "$want_sha" ] || {
    fail "$label: sha256 mismatch"
    return
  }
  local out
  out="$("$@" 2>&1 | tr -d '\033' | head -40)"
  if grep -qF -- "$want_ver" <<<"$out"; then
    pass "$label $want_ver (sha256 ok)"
  else
    fail "$label: version $want_ver not in: $(head -1 <<<"$out")"
  fi
}
check_prog bun "$IMAGE_DIR/bun" "$(m 'd["bun"]["sha256"]')" "$(m 'd["bun"]["version"]')" "$IMAGE_DIR/bun" --version
check_prog claude "$IMAGE_DIR/claude" "$(m 'd["claudeCode"]["sha256"]')" "$(m 'd["claudeCode"]["version"]')" \
  "$IMAGE_DIR/claude" --version
for name in $(m '" ".join(d["tools"])'); do
  ver="$(m "d['tools']['$name']['version']")"
  case "$name" in
    ffuf) cmd=("$TOOLS_BIN/ffuf" -V) ;;
    *) cmd=("$TOOLS_BIN/$name" -version) ;;
  esac
  check_prog "$name" "$TOOLS_BIN/$name" "$(m "d['tools']['$name']['sha256']")" "$ver" "${cmd[@]}"
done

# 3. Wordlists and templates.
for rel in $(m '" ".join(d["wordlists"])'); do
  want="$(m "d['wordlists']['$rel']['sha256']")"
  if [ -r "$WORDLISTS_DIR/$rel" ] && [ "$(sha "$WORDLISTS_DIR/$rel")" = "$want" ]; then
    pass "wordlist $rel"
  else
    fail "wordlist $rel missing or sha256 mismatch"
  fi
done
n="$(find "$WORDLISTS_DIR/nuclei-templates" -name '*.yaml' 2>/dev/null | wc -l)"
[ "$n" -gt 1000 ] && pass "nuclei-templates $(m 'd["nucleiTemplates"]["tag"]') ($n templates)" ||
  fail "nuclei-templates: only $n templates found"
[ -w "$WORDLISTS_DIR" ] && fail "$WORDLISTS_DIR is writable by $(id -un)" || pass "$WORDLISTS_DIR read-only"

if [ "$fails" -eq 0 ]; then
  echo "all checks passed"
else
  echo "$fails check(s) failed"
  exit 1
fi
