// registerSessionSecret (src/redact.ts): a session credential given as a full HTTP header
// line is blanked in every form — the full line, the header value, the bare token after a scheme
// word, and each long cookie value — so an echoed inner token never slips past redaction. All $0.
import { describe, expect, test } from "bun:test";
import { redactDeep, redactText, registerSessionSecret } from "../src/redact";

describe("registerSessionSecret", () => {
  test("blanks the bare token after a Bearer scheme word", () => {
    // A custom-looking token the generic Bearer/JWT patterns would not catch on their own.
    const token = "MYCUSTOMtoken_9f8e7d6c5b4a_longenough";
    registerSessionSecret(`Authorization: Bearer ${token}`);
    expect(redactText(`the raw token ${token} leaked`)).not.toContain(token);
    expect(redactText(`Authorization: Bearer ${token}`)).not.toContain(token);
  });

  test("blanks a custom-header value wherever it appears, incl. nested", () => {
    const value = "s3cr3tVALUEabcdef1234567890";
    registerSessionSecret(`X-Session: ${value}`);
    expect(redactText(`leaked ${value} here`)).not.toContain(value);
    const cleaned = redactDeep({ a: [{ note: `token=${value}` }], b: value });
    expect(JSON.stringify(cleaned)).not.toContain(value);
  });

  test("blanks a long cookie value but does not register a short one", () => {
    const sid = "AbCdEf0123456789longvalue";
    registerSessionSecret(`Cookie: sid=${sid}; r=1`);
    expect(redactText(`stolen ${sid} now`)).not.toContain(sid);
    // The short "1" is below the 8-char guard, so it is never registered (no over-redaction).
    expect(redactText("counter r=1 end")).toBe("counter r=1 end");
  });

  test("ignores a value with no colon and empty input", () => {
    expect(() => registerSessionSecret("")).not.toThrow();
    expect(() => registerSessionSecret(undefined)).not.toThrow();
    expect(() => registerSessionSecret("no-colon-here")).not.toThrow();
  });
});
