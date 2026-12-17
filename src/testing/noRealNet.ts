/**
 * Loaded before every test file (bunfig.toml). No test may reach a real cloud API (Vultr, AWS,
 * Google Cloud) or the real Anthropic API: any request to one of their addresses is refused here,
 * without touching the network, and recorded so a test can check. This guards this process's `fetch`; the Claude Code
 * program a worker starts is pointed at the model stand-in by its environment instead.
 */
export const realVultrAttempts: string[] = [];
export const realAwsAttempts: string[] = [];
export const realGcpAttempts: string[] = [];
export const realAnthropicAttempts: string[] = [];
/** Every refused cloud request, whichever cloud. */
export const realCloudAttempts: string[] = [];

const realFetch = globalThis.fetch;

function urlOf(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return String(input);
}

const under = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

const RULES: Array<{ domains: string[]; name: string; log: string[]; cloud: boolean }> = [
  { domains: ["vultr.com"], name: "Vultr API", log: realVultrAttempts, cloud: true },
  {
    domains: ["amazonaws.com", "aws.amazon.com"],
    name: "AWS API",
    log: realAwsAttempts,
    cloud: true,
  },
  {
    domains: ["googleapis.com", "google.com", "google.internal"],
    name: "Google Cloud API",
    log: realGcpAttempts,
    cloud: true,
  },
  { domains: ["anthropic.com"], name: "Anthropic API", log: realAnthropicAttempts, cloud: false },
];

const guarded = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = urlOf(input);
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    // Not an absolute URL: let fetch report it as usual.
  }
  for (const rule of RULES) {
    if (rule.domains.some((d) => under(host, d))) {
      rule.log.push(url);
      if (rule.cloud) realCloudAttempts.push(url);
      return Promise.reject(new Error(`Tests must never call the real ${rule.name} (${host}).`));
    }
  }
  return realFetch(input, init);
}) as typeof fetch;

globalThis.fetch = Object.assign(guarded, realFetch);
