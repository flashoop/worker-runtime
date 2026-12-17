// Blanks secrets before anything is stored, sent or logged.

export const REDACTED = "[redacted]";

const registered = new Set<string>();

/** Every later redaction in this process blanks this value (the model key, tokens). */
export function registerSecret(value: string | null | undefined): void {
  if (value && value.length >= 8) registered.add(value);
}

/**
 * Register a session credential given as a full HTTP header line (e.g.
 * `Authorization: Bearer eyJ…` or `Cookie: sid=…`). Redaction is exact-substring only, so a
 * caller that echoes just the inner token would slip past a whole-line registration; this
 * registers the line AND its inner pieces — the header value, the bare token after a
 * `Bearer`/`Token` scheme word, and each cookie value — so every form is blanked. Each piece
 * still passes through `registerSecret`, which keeps the ≥8-char guard, so short, common
 * substrings are never registered (they would over-redact).
 */
export function registerSessionSecret(headerLine: string | null | undefined): void {
  if (!headerLine) return;
  registerSecret(headerLine);
  const colon = headerLine.indexOf(":");
  if (colon === -1) return;
  const name = headerLine.slice(0, colon).trim().toLowerCase();
  const value = headerLine.slice(colon + 1).trim();
  registerSecret(value);
  const scheme = /^(?:Bearer|Token)\s+(\S+)$/i.exec(value);
  if (scheme) registerSecret(scheme[1]);
  if (name === "cookie") {
    for (const pair of value.split(";")) {
      const eq = pair.indexOf("=");
      const cookieValue = (eq === -1 ? "" : pair.slice(eq + 1)).trim();
      if (cookieValue.length >= 12) registerSecret(cookieValue);
    }
  }
}

const PATTERNS: Array<[RegExp, string]> = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  [
    /((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)["']?\s*[:=]\s*["']?)[^\s"'&,;]{6,}/gi,
    `$1${REDACTED}`,
  ],
];

export function redactText(text: string): string {
  let out = text;
  for (const secret of registered) out = out.split(secret).join(REDACTED);
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** `redactText` on every string inside a value. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactText(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactDeep(item)]),
    ) as T;
  }
  return value;
}
