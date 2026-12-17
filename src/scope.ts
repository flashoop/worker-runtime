// What a job may touch: its allowedHosts (checked by the server, and by the script agent), and
// on cloud workers only public addresses (the server's DNS check; the VM firewall).
import { lookup as dnsLookup } from "node:dns/promises";
import { domainToASCII } from "node:url";

/** Resolves a hostname to its addresses. Injected in tests. */
export type Lookup = (host: string) => Promise<string[]>;

export const systemLookup: Lookup = async (host) =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** A private, loopback, link-local, multicast, reserved or cloud metadata address. */
export function isInternalAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped?.[1]) return isInternalAddress(mapped[1]);
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || // link-local, includes the metadata address 169.254.169.254
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (!ip.includes(":")) return true; // not an address at all
  return (
    ip === "::" ||
    ip === "::1" ||
    /^f[cd]/.test(ip) || // unique local fc00::/7
    /^fe[89ab]/.test(ip) || // link-local fe80::/10
    ip.startsWith("ff") || // multicast
    ip.startsWith("::ffff:") // any other IPv4-mapped form
  );
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*$`);

export const isIpLiteral = (host: string) => IPV4.test(host) || host.includes(":");

/** A hostname in the form the checks compare: lower case, ASCII (punycode), no trailing dot. */
export function normalizeHost(raw: string): string | null {
  const lowered = raw.trim().toLowerCase().replace(/\.$/, "");
  // ASCII letters, digits, "-" and "." only (plus non-ASCII letters, for IDN).
  if (!lowered || /[^a-z0-9.\-\u0080-\uffff]/.test(lowered)) return null;
  if (IPV4.test(lowered)) return lowered;
  const ascii = domainToASCII(lowered);
  return ascii && HOSTNAME.test(ascii) ? ascii : null;
}

/** One allowedHosts entry, normalised; null when it is not a hostname, IPv4 or "*.domain". */
export function normalizePattern(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  const wildcard = trimmed.startsWith("*.");
  const host = normalizeHost(wildcard ? trimmed.slice(2) : trimmed);
  if (!host) return null;
  if (wildcard && (IPV4.test(host) || !host.includes("."))) return null;
  return wildcard ? `*.${host}` : host;
}

/** "*.example.com" matches its subdomains, not example.com itself; anything else must be equal. */
export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  const h = normalizeHost(host);
  if (!h) return false;
  return patterns.some((p) => (p.startsWith("*.") ? h.endsWith(p.slice(1)) : h === p));
}
