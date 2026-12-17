// The script a new worker VM runs once, as root, at first boot, on a machine made from the
// worker-runtime image.
import { WORKER_IMAGE } from "../image";

export type CloudInitInput = {
  jobId: string;
  enrollmentToken: string;
  /** Public HTTPS address of the control plane. */
  controlUrl: string;
  /** Checksum of the worker program the control plane serves. */
  bundleSha256: string;
  lifetimeSec: number;
  /** systemd MemoryMax of the worker, in MB. */
  memoryMaxMb: number;
  /** Egress allowlist: the hosts (and the control plane) the worker user may reach. Null: open. */
  egressHosts: string[] | null;
  /** The PAI archive's checksum when the job has PAI skills; null or absent: no PAI step. */
  paiSha256?: string | null;
  /**
   * Power the machine off this long after boot, whatever happens to the control plane. Only for
   * a provider that deletes a machine which powers itself off (AWS, with
   * InstanceInitiatedShutdownBehavior=terminate). Null or absent: no timer.
   */
  powerOffAfterSec?: number | null;
};

const SAFE = /^[A-Za-z0-9_.:/@-]+$/;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** The lines around the failure report. The cloud stand-ins run exactly this part of the script. */
export const REPORT_BEGIN = "# --- report_failure begin";
export const REPORT_END = "# --- report_failure end";
export const IMAGE_CHECK_BEGIN = "# --- image_check begin";
export const IMAGE_CHECK_END = "# --- image_check end";
export const PAI_BEGIN = "# --- pai begin";
export const PAI_END = "# --- pai end";
export const DNS_BEGIN = "# --- dns begin";
export const ALLOWLIST_END = "# --- allowlist end";
/** Where a VM unpacks the PAI tree: root's, read-only to the worker (ProtectSystem=strict too). */
export const VM_PAI_DIR = "/opt/worker-runtime/pai";

/** The address ranges the worker user can never reach (on top of the worker's own DNS check). */
export const BLOCKED_V4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

/**
 * Closes inbound access, blocks internal addresses for the worker user (and, with an egress
 * allowlist, everything but the job's hosts and the control plane, whose /w/llm proxy is the
 * only model API a worker uses), checks the
 * image's programs against their pinned checksums, downloads and checks the worker program,
 * and starts it as the unprivileged user with limits on memory, processes and run time.
 *
 * No key is ever in this script. The enrollment token is single-use, spent when the worker
 * registers, and the worker user cannot read the metadata service where this script stays.
 */
export function renderUserData(input: CloudInitInput): string {
  const url = new URL(input.controlUrl);
  const values: Record<string, string> = {
    jobId: input.jobId,
    token: input.enrollmentToken,
    url: input.controlUrl.replace(/\/+$/, ""),
    cpHost: url.hostname,
    cpPort: url.port || (url.protocol === "https:" ? "443" : "80"),
    bundleSha: input.bundleSha256,
    ...(input.paiSha256 ? { paiSha: input.paiSha256 } : {}),
    imageVersion: WORKER_IMAGE.version,
    imageDir: WORKER_IMAGE.dir,
    imageManifest: WORKER_IMAGE.manifest,
    toolsDir: WORKER_IMAGE.toolsDir,
    user: WORKER_IMAGE.user,
    bunSha: WORKER_IMAGE.bun.sha256,
    claudeSha: WORKER_IMAGE.claudeCode.sha256,
    ...Object.fromEntries(
      Object.entries(WORKER_IMAGE.tools).map(([name, t]) => [`tool_${name}`, t.sha256]),
    ),
  };
  // Every value goes inside single quotes below, so none may contain one.
  for (const [name, value] of Object.entries(values)) {
    if (!SAFE.test(value)) throw new Error(`cloud-init value "${name}" has unexpected characters`);
  }
  const egress = input.egressHosts ? [...new Set(input.egressHosts)] : null;
  for (const host of egress ?? []) {
    if (!HOST.test(host)) throw new Error(`egress host "${host}" is not a plain hostname`);
  }
  const lifetime = Math.max(60, Math.floor(input.lifetimeSec));
  const powerOff = input.powerOffAfterSec
    ? `# 0. A backstop that needs no control plane: this machine powers off once its time is up,
#    and its provider then deletes it.
systemd-run --unit=worker-runtime-poweroff --on-active=${Math.max(lifetime, Math.floor(input.powerOffAfterSec))}s /usr/bin/systemctl poweroff
`
    : "";
  const memoryMaxMb = Math.max(512, Math.floor(input.memoryMaxMb));
  const toolChecks = Object.keys(WORKER_IMAGE.tools)
    .map((name) => `echo '${values[`tool_${name}`]}  ${values.toolsDir}/${name}' | sha256sum -c -`)
    .join("\n");

  const pai = values.paiSha
    ? `${PAI_BEGIN}
# 5b. The PAI tree this job's skills come from, checked against its checksum, then unpacked for
#     the worker user to read and never change: root owns it, and nothing in it is writable.
PAI_SHA256='${values.paiSha}'
PAI_DIR='${VM_PAI_DIR}'
curl -fsSL --retry 8 --retry-delay 5 --retry-all-errors -K /root/.lab-curl -o "$DIR/pai.tar.gz" "$CONTROL_URL/w/pai"
echo "$PAI_SHA256  $DIR/pai.tar.gz" | sha256sum -c -
install -d -m 755 "$PAI_DIR"
tar -xzf "$DIR/pai.tar.gz" -C "$PAI_DIR" --no-same-owner --no-same-permissions
rm -f "$DIR/pai.tar.gz"
if [ -n "$(find "$PAI_DIR" ! -type f ! -type d -print -quit)" ]; then
  echo "the PAI archive holds something other than files and folders"
  false
fi
chmod -R a+rX,a-w "$PAI_DIR"
${PAI_END}
`
    : "";
  const paiEnv = values.paiSha
    ? "LAB_PAI_STAGED=$PAI_DIR\nLAB_PAI_STAGED_SHA256=$PAI_SHA256\n"
    : "";

  const allowlist = egress
    ? `# 3b. Egress allowlist: the worker user reaches only these hosts (ports 80/443), the control
#     plane, and DNS (port 53 only) on the VM's nameservers: on Vultr /etc/resolv.conf names an
#     outside resolver, not the 127.0.0.53 stub, so without this the worker cannot even resolve
#     the control plane. Addresses are resolved once, now.
ALLOW_HOSTS='${egress.join(" ")}'
allow_tcp() { iptables -A LAB_EGRESS -d "$1" -p tcp -m multiport --dports "$2" -j ACCEPT; }
for ns in $NAMESERVERS; do
  iptables -A LAB_EGRESS -d "$ns" -p udp --dport 53 -j ACCEPT
  iptables -A LAB_EGRESS -d "$ns" -p tcp --dport 53 -j ACCEPT
done
for h in $ALLOW_HOSTS; do
  for ip in $(getent ahostsv4 "$h" | awk '{print $1}' | sort -u); do allow_tcp "$ip" 80,443; done
done
for ip in $(getent ahostsv4 "$CP_HOST" | awk '{print $1}' | sort -u); do allow_tcp "$ip" "$CP_PORT"; done
iptables -A LAB_EGRESS -o lo -j ACCEPT
iptables -A LAB_EGRESS -j REJECT
${ALLOWLIST_END}
`
    : "";

  return `#!/bin/bash
# worker-runtime bootstrap for job ${values.jobId}. Runs once at first boot.
set -Eeuo pipefail
umask 077
LOG=/var/log/worker-runtime-bootstrap.log
exec >"$LOG" 2>&1
echo "bootstrap started"

JOB_ID='${values.jobId}'
CONTROL_URL='${values.url}'
CP_HOST='${values.cpHost}'
CP_PORT='${values.cpPort}'
ENROLLMENT_TOKEN='${values.token}'
BUNDLE_SHA256='${values.bundleSha}'
LAB_USER='${values.user}'
DIR=/opt/worker-runtime

${REPORT_BEGIN}
# If a step fails, send the end of this log to the job's transcript once, then stop. The token
# and anything shaped like a credential are taken out first; the control plane masks it again.
# The machine is deleted by the control plane, never by this script (it holds no cloud key).
report_failure() {
  local line="$1" text cfg
  trap - ERR
  set +e
  text="$(tail -n 50 "$LOG" 2>/dev/null)"
  text="\${text//"$ENROLLMENT_TOKEN"/[redacted]}"
  text="$(printf '%s\\n' "$text" | sed -E \\
    -e 's/([Bb]earer)[[:space:]]+[^[:space:]]+/\\1 [redacted]/g' \\
    -e 's/([Tt][Oo][Kk][Ee][Nn]=)[^[:space:]&]+/\\1[redacted]/g' | tail -c 8192)"
  cfg="$(mktemp)"
  printf 'header = "Authorization: Bearer %s"\\n' "$ENROLLMENT_TOKEN" >"$cfg"
  printf '%s' "$text" | curl -sS --max-time 15 -K "$cfg" -H 'Content-Type: text/plain' \\
    --data-binary @- -o /dev/null "$CONTROL_URL/w/jobs/$JOB_ID/bootstrap-failure?line=$line"
  rm -f "$cfg"
  echo "bootstrap failed at line $line"
  exit 1
}
trap 'report_failure "$LINENO"' ERR
${REPORT_END}

${powerOff}
# 1. Nobody logs in to a worker. Close SSH and all other inbound traffic.
systemctl disable --now ssh.socket ssh.service 2>/dev/null || true
if command -v ufw >/dev/null; then
  ufw default deny incoming || true
  ufw default allow outgoing || true
  ufw --force enable || true
fi

# 2. The unprivileged user the worker and its tools run as (the image has it already).
id "$LAB_USER" >/dev/null 2>&1 ||
  useradd --system --create-home --home-dir /var/lib/worker-runtime --shell /usr/sbin/nologin "$LAB_USER"

# 3. That user never reaches internal addresses (metadata service included), whatever a tool
#    resolves or is told: one chain, jumped to first for every packet the user sends.
iptables -N LAB_EGRESS
iptables -I OUTPUT 1 -m owner --uid-owner "$LAB_USER" -j LAB_EGRESS
for net in ${BLOCKED_V4.join(" ")}; do iptables -A LAB_EGRESS -d "$net" -j REJECT; done
ip6tables -I OUTPUT 1 -m owner --uid-owner "$LAB_USER" ! -o lo -j REJECT

# 3a. The VM's IPv4 nameservers, as /etc/resolv.conf names them. The first is the resolver the
#     worker's tools are told to use (httpx -r); 127.0.0.53, the systemd-resolved stub, if none.
${DNS_BEGIN}
RESOLV_CONF=/etc/resolv.conf
ipv4_ns() { awk '$1 == "nameserver" && $2 ~ /^[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+$/ { print $2 }' "$RESOLV_CONF" 2>/dev/null || true; }
NAMESERVERS=$(ipv4_ns | awk '!seen[$0]++')
LAB_RESOLVER=$(ipv4_ns | head -n 1)
LAB_RESOLVER=\${LAB_RESOLVER:-127.0.0.53}
${allowlist}
# 4. The worker image: the Bun, Claude Code and tools this control plane pins, unchanged since
#    the image was built. A mismatch fails start-up, and is reported.
${IMAGE_CHECK_BEGIN}
IMAGE_VERSION='${values.imageVersion}'
IMAGE_DIR='${values.imageDir}'
IMAGE_MANIFEST='${values.imageManifest}'
echo "image manifest: $(head -c 600 "$IMAGE_MANIFEST")"
python3 -I -c 'import json, sys; m = json.load(open(sys.argv[1])); v = m.get("imageVersion"); sys.exit(0 if v == sys.argv[2] else "worker image version %r, expected %r" % (v, sys.argv[2]))' "$IMAGE_MANIFEST" "$IMAGE_VERSION"
echo '${values.bunSha}  ${values.imageDir}/bun' | sha256sum -c -
echo '${values.claudeSha}  ${values.imageDir}/claude' | sha256sum -c -
${toolChecks}
${IMAGE_CHECK_END}

# 5. The worker program from the control plane, checked against its checksum. The token is
#    given to curl in a file, so it never shows up in the process list.
install -d -m 755 "$DIR"
printf 'header = "Authorization: Bearer %s"\\n' "$ENROLLMENT_TOKEN" >/root/.lab-curl
curl -fsSL --retry 8 --retry-delay 5 --retry-all-errors -K /root/.lab-curl -o "$DIR/runner.js" "$CONTROL_URL/w/bundle"
echo "$BUNDLE_SHA256  $DIR/runner.js" | sha256sum -c -
chmod 644 "$DIR/runner.js"
${pai}rm -f /root/.lab-curl

# 6. What the worker needs to know: its job, where to report, its single-use token, where the
#    image's programs are, and the local DNS resolver its tools use.
cat >/etc/worker-runtime.env <<ENVEOF
LAB_JOB_ID=$JOB_ID
LAB_CONTROL_URL=$CONTROL_URL
LAB_ENROLLMENT_TOKEN=$ENROLLMENT_TOKEN
LAB_CLAUDE_CODE_PATH=$IMAGE_DIR/claude
LAB_TOOLS_BIN=${values.toolsDir}
LAB_RESOLVER=$LAB_RESOLVER
${paiEnv}ENVEOF
chmod 600 /etc/worker-runtime.env

# 7. Run the worker once, unprivileged, with hard limits. It is never restarted.
cat >/etc/systemd/system/worker-runtime.service <<UNITEOF
[Unit]
Description=worker-runtime worker for $JOB_ID
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$LAB_USER
Group=$LAB_USER
WorkingDirectory=/var/lib/worker-runtime
EnvironmentFile=/etc/worker-runtime.env
Environment=BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
ExecStart=$IMAGE_DIR/bun --no-env-file $DIR/runner.js
Restart=no
RuntimeMaxSec=${lifetime}
TasksMax=128
MemoryMax=${memoryMaxMb}M
CPUQuota=90%
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictSUIDSGID=true
ReadWritePaths=/var/lib/worker-runtime
UNITEOF
systemctl daemon-reload
systemctl start worker-runtime.service

# 8. systemd read the file when it started the worker; the token need not stay on disk.
rm -f /etc/worker-runtime.env
echo "bootstrap finished"
`;
}
