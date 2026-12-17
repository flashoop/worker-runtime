// The worker image: a Vultr snapshot, an AWS AMI or a GCP image, each built by image/build.sh
// through Packer, which the operator runs. The start-up script of every VM checks the image
// against these values before it starts the worker. A test keeps image/build.sh and the installed
// Agent SDK in step with them: a new Bun, Claude Code or tool version means raising `version` and
// building new images.

const PD = "https://github.com/projectdiscovery";
const SECLISTS_COMMIT = "3c739ce9a4d12916fad711ff0ec2dedbce0d12a1";
const RESOLVERS_COMMIT = "6047aa832a85852caa6ec7d0c2e071bd823a749e";
const SECLISTS = `https://raw.githubusercontent.com/danielmiessler/SecLists/${SECLISTS_COMMIT}`;

export const WORKER_IMAGE = {
  version: "4",
  /** Bun and Claude Code (owned by root, read-only to the worker). */
  dir: "/opt/worker-runtime-image",
  /** The CLI tools (owned by root, read-only to the worker). */
  toolsDir: "/opt/tools/bin",
  /** Static wordlists and the nuclei templates (owned by root, read-only to everyone). */
  wordlistsDir: "/opt/wordlists",
  /** What build.sh wrote: versions and checksums, never a secret. */
  manifest: "/etc/worker-runtime-image.json",
  /** The unprivileged user the worker runs as. */
  user: "lab",
  bun: {
    version: "1.4.4",
    url: "https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-linux-x64.zip",
    zipSha256: "bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c",
    sha256: "10702245766b225e70bbf6235fd6b47214fd94b4760d00ffaed8ab0df57ac235",
  },
  /** The native program of the Agent SDK's linux-x64 package, at the SDK version in bun.lock. */
  claudeCode: {
    version: "2.1.337",
    npmPackage: "@anthropic-ai/claude-agent-sdk-linux-x64",
    npmVersion: "0.3.337",
    url: "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-x64/-/claude-agent-sdk-linux-x64-0.3.337.tgz",
    npmIntegrity:
      "sha512-4O0BKnqie2cr4Ey2KT3s5jwt7xHVz+qTWcqSJ8tNyiSr2p0DJbxcoHwT8neP+5+KV75kjN+UixBCpXPdcWe/4w==",
    sha256: "e102f5752019657477a0f39f9c8eed2bab7bf99e6adbbe4be10f939a8990e282",
  },
  /**
   * ProjectDiscovery and ffuf releases, each out at least two months when pinned (2026-12-08).
   * zipSha256 is the release archive's published checksum (a .zip, or ffuf's .tar.gz); sha256 is
   * the program inside it. The session runs them itself, through Bash, from TOOLS_BIN (on PATH).
   * alterx (v3) generates subdomain permutations offline.
   */
  tools: {
    httpx: {
      version: "1.12.0",
      url: `${PD}/httpx/releases/download/v1.12.0/httpx_1.12.0_linux_amd64.zip`,
      zipSha256: "9d8439e8b6c9aa7d1e2314817a392e00d5178da3af5652f7475f88868f418f76",
      sha256: "6d78b83b4da452a7e0bd3613c4fae04cbf523209f083904b563f4d4406a680b0",
    },
    katana: {
      version: "1.8.0",
      url: `${PD}/katana/releases/download/v1.8.0/katana_1.8.0_linux_amd64.zip`,
      zipSha256: "cb027ae99d0757061b70c07a15c7a80f62c5a535ab52c4a329f80c4b0a7309d2",
      sha256: "3214c11a0548667b37ec17bbb691706b7e0de1f0f24b3ead2ee12c301ebc1bbc",
    },
    subfinder: {
      version: "2.17.0",
      url: `${PD}/subfinder/releases/download/v2.17.0/subfinder_2.17.0_linux_amd64.zip`,
      zipSha256: "a39c3e5c7a26ef3c430915c4d6cbf7716a00f26769a75e9405aba796142eba37",
      sha256: "bf4ad8590702b0bb92be9b3be185f96a230b047c9b97f2831cf8914344f0b15a",
    },
    ffuf: {
      version: "2.3.0",
      url: "https://github.com/ffuf/ffuf/releases/download/v2.3.0/ffuf_2.3.0_linux_amd64.tar.gz",
      zipSha256: "b2a3c725fcb9da175159682f54d6e9149f2905b00d84d155e7efc5d599975ceb",
      sha256: "4b52c335d166cfb9a7ed0f1d8c5626f00d0c8510c3aeb4097bd60acba94ea52f",
    },
    nuclei: {
      version: "3.11.1",
      url: `${PD}/nuclei/releases/download/v3.11.1/nuclei_3.11.1_linux_amd64.zip`,
      zipSha256: "ea63d4ae232808cd7c6bc00d0142428e231fab59dae01042246097d195835ab6",
      sha256: "c49588140f357cbdddd5436dec11201953a4c5390faeec90777f9ee2cfd70251",
    },
    dnsx: {
      version: "1.3.1",
      url: `${PD}/dnsx/releases/download/v1.3.1/dnsx_1.3.1_linux_amd64.zip`,
      zipSha256: "438b964653056dd51dcfe614b1a16f8bced3cc48a1d27bc07cc6fdf2ef2a9533",
      sha256: "5fca43ddfe95922d8d88a859c1fcc59fee327bf39ae574db66d391c6675b8ba3",
    },
    naabu: {
      version: "2.6.1",
      url: `${PD}/naabu/releases/download/v2.6.1/naabu_2.6.1_linux_amd64.zip`,
      zipSha256: "018c4c9884dea971eda860435ede3021d1150732f34cfd245498c6726d8cab90",
      sha256: "6c0aac4253aebe95bbc13d4712a5f8caf7db9c9b62d6bc1fb4c56594cfa45165",
    },
    alterx: {
      version: "0.1.0",
      url: `${PD}/alterx/releases/download/v0.1.0/alterx_0.1.0_linux_amd64.zip`,
      zipSha256: "ffae5b25138cb27b58900b9b5849e02d0390385fce404252d32e469f2a0e97ac",
      sha256: "d54445cfc4a39bbcf76ca8557be17dbf72317c990543c26d26cb8157906f34f8",
    },
  },
  /**
   * Wordlists under wordlistsDir, each from a fixed commit (so the checksum never moves).
   * web-content/common.txt is byte-identical to the common.txt the PAI repo used to carry.
   */
  wordlists: {
    "dns/subdomains-top1million-5000.txt": {
      url: `${SECLISTS}/Discovery/DNS/subdomains-top1million-5000.txt`,
      sha256: "e331367c140298cb179114fdeefa78f58f696219f0dec017a28bb79487cfcf19",
    },
    "dns/subdomains-top1million-20000.txt": {
      url: `${SECLISTS}/Discovery/DNS/subdomains-top1million-20000.txt`,
      sha256: "685fad386d19c3b7ecbcd18645606bc5c47a3b2339fa3d79f44c46bd9e79c1ef",
    },
    "web-content/common.txt": {
      url: `${SECLISTS}/Discovery/Web-Content/common.txt`,
      sha256: "47fb86ca6fb3f97e5491161581900d6d99851fb16764eacddf16aa85617c956a",
    },
    "dns/resolvers.txt": {
      url: `https://raw.githubusercontent.com/trickest/resolvers/${RESOLVERS_COMMIT}/resolvers.txt`,
      sha256: "03afdb37cd2f75c30c52638e379036df8b01282f21e60c14afde7eaaee3c778e",
    },
  },
  /** A whole repository: pinned by tag, verified by the commit the tag resolves to. */
  nucleiTemplates: {
    repo: "https://github.com/projectdiscovery/nuclei-templates.git",
    tag: "v10.4.9",
    commit: "893122ffce8ebf8e264f15d2cd3960cb1dd36d6c",
  },
} as const;

export type ImagePins = typeof WORKER_IMAGE;
