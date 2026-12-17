#!/bin/bash
# The worker-runtime worker image.
#
# One script, two targets (TARGET_ENV):
#   vm         a cloud image (Vultr snapshot, AWS AMI, GCP image), built by Packer on a throwaway
#              Ubuntu 24.04 machine (worker-runtime.pkr.hcl). The default.
#   container  a local OCI image (image/Containerfile), for reproducing and testing the build with
#              Podman or Docker without any cloud.
#
# The core installation phase is identical for both targets: explicit apt dependencies, the pinned
# Bun, Claude Code, CLI tools and wordlists, each checked against its sha256 (a git tag + commit
# for the nuclei templates). Only the VM-hardening phase at the end is gated on TARGET_ENV=vm:
# SSH off, no unattended upgrades, build login keys and host keys removed, cloud-init reset.
#
# Run as root. No key, token, skill or job value is ever put in the image. The versions below are
# pinned in src/image.ts; tests/cloudInit.test.ts keeps the two in step.
set -Eeuo pipefail
umask 022

TARGET_ENV="${TARGET_ENV:-vm}"
case "$TARGET_ENV" in
  vm | container) ;;
  *)
    echo "TARGET_ENV must be 'vm' or 'container' (got '$TARGET_ENV')" >&2
    exit 1
    ;;
esac

IMAGE_VERSION='4'
IMAGE_DIR='/opt/worker-runtime-image'
TOOLS_DIR='/opt/tools/bin'
WORDLISTS_DIR='/opt/wordlists'
IMAGE_MANIFEST='/etc/worker-runtime-image.json'
LAB_USER='lab'
LAB_HOME='/var/lib/worker-runtime'
BUN_VERSION='1.4.4'
BUN_URL='https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-linux-x64.zip'
BUN_ZIP_SHA256='bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c'
BUN_SHA256='10702245766b225e70bbf6235fd6b47214fd94b4760d00ffaed8ab0df57ac235'
CLAUDE_CODE_VERSION='2.1.337'
CLAUDE_CODE_URL='https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-x64/-/claude-agent-sdk-linux-x64-0.3.337.tgz'
CLAUDE_CODE_INTEGRITY='sha512-4O0BKnqie2cr4Ey2KT3s5jwt7xHVz+qTWcqSJ8tNyiSr2p0DJbxcoHwT8neP+5+KV75kjN+UixBCpXPdcWe/4w=='
CLAUDE_CODE_SHA256='e102f5752019657477a0f39f9c8eed2bab7bf99e6adbbe4be10f939a8990e282'

# The OS packages the core phase installs explicitly (no blanket upgrade). Versions are not
# hard-pinned here because the Ubuntu 24.04 archive rotates point releases out within weeks, which
# would break reproducibility; the resolved versions are recorded in the image manifest instead.
# Every binary and wordlist downloaded below is still verified by sha256 (or a pinned git commit).
#   libpcap0.8t64: naabu's packet-capture library.  git: cloning the pinned nuclei templates.
APT_PACKAGES='ca-certificates curl git jq unzip tar python3 iptables libpcap0.8t64'

# CLI tools: "name version url zip-sha256 program-sha256", one per line. The archive type is read
# from the url (.zip or .tar.gz). zip-sha256 is the release's published checksum; program-sha256 is
# the program inside the archive. Each is verified before install; both are recorded in the manifest.
TOOLS="
httpx 1.12.0 https://github.com/projectdiscovery/httpx/releases/download/v1.12.0/httpx_1.12.0_linux_amd64.zip 9d8439e8b6c9aa7d1e2314817a392e00d5178da3af5652f7475f88868f418f76 6d78b83b4da452a7e0bd3613c4fae04cbf523209f083904b563f4d4406a680b0
katana 1.8.0 https://github.com/projectdiscovery/katana/releases/download/v1.8.0/katana_1.8.0_linux_amd64.zip cb027ae99d0757061b70c07a15c7a80f62c5a535ab52c4a329f80c4b0a7309d2 3214c11a0548667b37ec17bbb691706b7e0de1f0f24b3ead2ee12c301ebc1bbc
subfinder 2.17.0 https://github.com/projectdiscovery/subfinder/releases/download/v2.17.0/subfinder_2.17.0_linux_amd64.zip a39c3e5c7a26ef3c430915c4d6cbf7716a00f26769a75e9405aba796142eba37 bf4ad8590702b0bb92be9b3be185f96a230b047c9b97f2831cf8914344f0b15a
ffuf 2.3.0 https://github.com/ffuf/ffuf/releases/download/v2.3.0/ffuf_2.3.0_linux_amd64.tar.gz b2a3c725fcb9da175159682f54d6e9149f2905b00d84d155e7efc5d599975ceb 4b52c335d166cfb9a7ed0f1d8c5626f00d0c8510c3aeb4097bd60acba94ea52f
nuclei 3.11.1 https://github.com/projectdiscovery/nuclei/releases/download/v3.11.1/nuclei_3.11.1_linux_amd64.zip ea63d4ae232808cd7c6bc00d0142428e231fab59dae01042246097d195835ab6 c49588140f357cbdddd5436dec11201953a4c5390faeec90777f9ee2cfd70251
dnsx 1.3.1 https://github.com/projectdiscovery/dnsx/releases/download/v1.3.1/dnsx_1.3.1_linux_amd64.zip 438b964653056dd51dcfe614b1a16f8bced3cc48a1d27bc07cc6fdf2ef2a9533 5fca43ddfe95922d8d88a859c1fcc59fee327bf39ae574db66d391c6675b8ba3
naabu 2.6.1 https://github.com/projectdiscovery/naabu/releases/download/v2.6.1/naabu_2.6.1_linux_amd64.zip 018c4c9884dea971eda860435ede3021d1150732f34cfd245498c6726d8cab90 6c0aac4253aebe95bbc13d4712a5f8caf7db9c9b62d6bc1fb4c56594cfa45165
alterx 0.1.0 https://github.com/projectdiscovery/alterx/releases/download/v0.1.0/alterx_0.1.0_linux_amd64.zip ffae5b25138cb27b58900b9b5849e02d0390385fce404252d32e469f2a0e97ac d54445cfc4a39bbcf76ca8557be17dbf72317c990543c26d26cb8157906f34f8
"

# Wordlists baked into /opt/wordlists: "relpath url sha256", one per line. Each url names an exact
# commit of SecLists (3c739ce9) or trickest/resolvers (6047aa83), so the file never moves.
WORDLISTS="
dns/subdomains-top1million-5000.txt https://raw.githubusercontent.com/danielmiessler/SecLists/3c739ce9a4d12916fad711ff0ec2dedbce0d12a1/Discovery/DNS/subdomains-top1million-5000.txt e331367c140298cb179114fdeefa78f58f696219f0dec017a28bb79487cfcf19
dns/subdomains-top1million-20000.txt https://raw.githubusercontent.com/danielmiessler/SecLists/3c739ce9a4d12916fad711ff0ec2dedbce0d12a1/Discovery/DNS/subdomains-top1million-20000.txt 685fad386d19c3b7ecbcd18645606bc5c47a3b2339fa3d79f44c46bd9e79c1ef
web-content/common.txt https://raw.githubusercontent.com/danielmiessler/SecLists/3c739ce9a4d12916fad711ff0ec2dedbce0d12a1/Discovery/Web-Content/common.txt 47fb86ca6fb3f97e5491161581900d6d99851fb16764eacddf16aa85617c956a
dns/resolvers.txt https://raw.githubusercontent.com/trickest/resolvers/6047aa832a85852caa6ec7d0c2e071bd823a749e/resolvers.txt 03afdb37cd2f75c30c52638e379036df8b01282f21e60c14afde7eaaee3c778e
"

# Nuclei templates: a whole repo, so pinned by git tag and verified by the commit the tag resolves to.
NUCLEI_TEMPLATES_REPO='https://github.com/projectdiscovery/nuclei-templates.git'
NUCLEI_TEMPLATES_TAG='v10.4.9'
NUCLEI_TEMPLATES_COMMIT='893122ffce8ebf8e264f15d2cd3960cb1dd36d6c'

if [ "$(id -u)" -ne 0 ]; then
  echo "build.sh must run as root" >&2
  exit 1
fi
if [ "$(uname -m)" != "x86_64" ]; then
  echo "build.sh builds the x86_64 image only" >&2
  exit 1
fi
# shellcheck disable=SC1091
. /etc/os-release
if [ "${ID:-}" != "ubuntu" ] || [ "${VERSION_ID:-}" != "24.04" ]; then
  echo "build.sh needs Ubuntu 24.04 (found ${ID:-?} ${VERSION_ID:-?})" >&2
  exit 1
fi

echo "== worker-runtime image v$IMAGE_VERSION, TARGET_ENV=$TARGET_ENV =="

# ---------------------------------------------------------------------------------------------
# Core installation phase (identical for vm and container).
# ---------------------------------------------------------------------------------------------

# 0. OS packages. Wait for any boot-time apt/unattended-upgrades lock first (cloud VMs), then
#    install exactly what the build and the tools need, with no recommended extras.
export DEBIAN_FRONTEND=noninteractive
wait_for_apt() {
  for _ in $(seq 1 60); do
    fuser /var/lib/dpkg/lock-frontend /var/lib/apt/lists/lock >/dev/null 2>&1 || return 0
    sleep 5
  done
}
wait_for_apt
apt-get update -y
# shellcheck disable=SC2086
apt-get install -y --no-install-recommends $APT_PACKAGES

for tool in curl python3 sha256sum tar unzip git iptables getent; do
  command -v "$tool" >/dev/null || {
    echo "missing tool after apt install: $tool" >&2
    exit 1
  }
done

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
install -d -m 755 "$IMAGE_DIR" "$TOOLS_DIR" "$WORDLISTS_DIR"

unzip_one() { # zip, member name, destination
  python3 -I -c 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); n = [x for x in z.namelist() if x == sys.argv[2] or x.endswith("/" + sys.argv[2])][0]; open(sys.argv[3], "wb").write(z.read(n))' "$1" "$2" "$3"
}
untar_one() { # tarball, member name, destination
  python3 -I -c 'import sys, tarfile; t = tarfile.open(sys.argv[1]); n = [m for m in t.getnames() if m == sys.argv[2] or m.endswith("/" + sys.argv[2])][0]; open(sys.argv[3], "wb").write(t.extractfile(n).read())' "$1" "$2" "$3"
}

# 1. Bun: the zip and the program inside it, each against its checksum.
curl -fsSL --retry 5 --retry-delay 3 -o "$WORK/bun.zip" "$BUN_URL"
echo "$BUN_ZIP_SHA256  $WORK/bun.zip" | sha256sum -c -
unzip_one "$WORK/bun.zip" bun "$WORK/bun"
echo "$BUN_SHA256  $WORK/bun" | sha256sum -c -
install -m 755 "$WORK/bun" "$IMAGE_DIR/bun"
[ "$("$IMAGE_DIR/bun" --version)" = "$BUN_VERSION" ] || {
  echo "unexpected Bun version" >&2
  exit 1
}

# 2. Claude Code: the native program of the Agent SDK's linux-x64 package. The package against
#    its npm integrity (sha512), the program inside it against its sha256.
curl -fsSL --retry 5 --retry-delay 3 -o "$WORK/claude-code.tgz" "$CLAUDE_CODE_URL"
found="$(python3 -I -c 'import base64, hashlib, sys
h = hashlib.sha512()
with open(sys.argv[1], "rb") as f:
    for chunk in iter(lambda: f.read(1 << 20), b""):
        h.update(chunk)
print("sha512-" + base64.b64encode(h.digest()).decode())' "$WORK/claude-code.tgz")"
if [ "$found" != "$CLAUDE_CODE_INTEGRITY" ]; then
  echo "Claude Code package: integrity $found, expected $CLAUDE_CODE_INTEGRITY" >&2
  exit 1
fi
tar -xzf "$WORK/claude-code.tgz" -C "$WORK" package/claude
echo "$CLAUDE_CODE_SHA256  $WORK/package/claude" | sha256sum -c -
install -m 755 "$WORK/package/claude" "$IMAGE_DIR/claude"
found="$(env -i PATH=/usr/bin:/bin HOME="$WORK" DISABLE_AUTOUPDATER=1 "$IMAGE_DIR/claude" --version)"
if [ "$found" != "$CLAUDE_CODE_VERSION (Claude Code)" ]; then
  echo "unexpected Claude Code version: $found" >&2
  exit 1
fi

# 3. The CLI tools: each release archive against its published checksum, the program inside it
#    against its own. Owned by root, read-only to the worker user.
tools_json=""
while read -r name version url zip_sha sha; do
  [ -z "$name" ] && continue
  case "$url" in
    *.tar.gz) ext=tar.gz ;;
    *.zip) ext=zip ;;
    *)
      echo "tool $name: unknown archive type in $url" >&2
      exit 1
      ;;
  esac
  curl -fsSL --retry 5 --retry-delay 3 -o "$WORK/$name.$ext" "$url"
  echo "$zip_sha  $WORK/$name.$ext" | sha256sum -c -
  if [ "$ext" = zip ]; then
    unzip_one "$WORK/$name.$ext" "$name" "$WORK/$name"
  else
    untar_one "$WORK/$name.$ext" "$name" "$WORK/$name"
  fi
  echo "$sha  $WORK/$name" | sha256sum -c -
  install -m 755 "$WORK/$name" "$TOOLS_DIR/$name"
  tools_json="$tools_json${tools_json:+,}\"$name\":{\"version\":\"$version\",\"sha256\":\"$sha\"}"
done <<<"$TOOLS"

# 4. Wordlists: each pinned file against its sha256, read-only to everyone.
wordlists_json=""
while read -r relpath url sha; do
  [ -z "$relpath" ] && continue
  dest="$WORDLISTS_DIR/$relpath"
  install -d -m 755 "$(dirname "$dest")"
  curl -fsSL --retry 5 --retry-delay 3 -o "$WORK/wl" "$url"
  echo "$sha  $WORK/wl" | sha256sum -c -
  install -m 644 "$WORK/wl" "$dest"
  wordlists_json="$wordlists_json${wordlists_json:+,}\"$relpath\":{\"sha256\":\"$sha\"}"
done <<<"$WORDLISTS"

# 5. Nuclei templates: clone the pinned tag shallowly, confirm the commit, drop the .git history.
git clone --depth 1 --branch "$NUCLEI_TEMPLATES_TAG" "$NUCLEI_TEMPLATES_REPO" "$WORK/nuclei-templates"
got="$(git -C "$WORK/nuclei-templates" rev-parse HEAD)"
if [ "$got" != "$NUCLEI_TEMPLATES_COMMIT" ]; then
  echo "nuclei templates $NUCLEI_TEMPLATES_TAG: commit $got, expected $NUCLEI_TEMPLATES_COMMIT" >&2
  exit 1
fi
rm -rf "$WORK/nuclei-templates/.git"
rm -rf "$WORDLISTS_DIR/nuclei-templates"
cp -a "$WORK/nuclei-templates" "$WORDLISTS_DIR/nuclei-templates"

# Everything under /opt is owned by root and only readable by the worker user.
chown -R root:root "$IMAGE_DIR" "$TOOLS_DIR" "$WORDLISTS_DIR"
chmod -R a-w "$WORDLISTS_DIR"
find "$WORDLISTS_DIR" -type d -exec chmod 755 {} +

# 6. The manifest the start-up script checks: versions and checksums, nothing secret. It also
#    records the resolved versions of the explicit apt packages, for auditing.
apt_json=""
for pkg in $APT_PACKAGES; do
  ver="$(dpkg-query -W -f='${Version}' "$pkg" 2>/dev/null || echo unknown)"
  apt_json="$apt_json${apt_json:+,}\"$pkg\":\"$ver\""
done
cat >"$IMAGE_MANIFEST" <<EOF
{"imageVersion":"$IMAGE_VERSION","targetEnv":"$TARGET_ENV","bun":{"version":"$BUN_VERSION","sha256":"$BUN_SHA256"},"claudeCode":{"version":"$CLAUDE_CODE_VERSION","sha256":"$CLAUDE_CODE_SHA256"},"tools":{$tools_json},"wordlists":{$wordlists_json},"nucleiTemplates":{"tag":"$NUCLEI_TEMPLATES_TAG","commit":"$NUCLEI_TEMPLATES_COMMIT"},"aptPackages":{$apt_json},"builtAt":"$(date -u +%Y-%m-%dT%H:%M:%SZ)"}
EOF
chmod 644 "$IMAGE_MANIFEST"

# 7. The unprivileged user every worker and its tools run as.
id "$LAB_USER" >/dev/null 2>&1 ||
  useradd --system --create-home --home-dir "$LAB_HOME" --shell /usr/sbin/nologin "$LAB_USER"

# ---------------------------------------------------------------------------------------------
# VM-hardening phase (TARGET_ENV=vm only). A container has no systemd, no build SSH keys and no
# cloud-init, so none of this applies there.
# ---------------------------------------------------------------------------------------------
if [ "$TARGET_ENV" = vm ]; then
  # Machines made from this image stay quiet and fixed: SSH off at boot (not stopped now, since
  # Packer is connected through it), and no automatic package updates during a job.
  if command -v systemctl >/dev/null && [ -d /run/systemd/system ]; then
    systemctl disable ssh.socket ssh.service 2>/dev/null || true
    systemctl disable apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service 2>/dev/null || true
  fi

  # Nothing of the build stays: Packer's login key (root on Vultr, ubuntu on AWS, packer on GCP),
  # the SSH host keys, shell history.
  rm -f /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys /etc/ssh/ssh_host_* \
    /root/.bash_history /home/*/.bash_history

  # Reset cloud-init, so each machine made from this image runs its own user-data at first boot.
  # Works the same on Vultr, AWS and GCP.
  if command -v cloud-init >/dev/null; then
    cloud-init clean --logs --machine-id || cloud-init clean --logs
  fi
  sync
fi

echo "worker-runtime image $IMAGE_VERSION ($TARGET_ENV) built: Bun $BUN_VERSION, Claude Code $CLAUDE_CODE_VERSION, tools: $(echo "$TOOLS" | awk 'NF {printf "%s %s ", $1, $2}')"
