import { describe, expect, test } from "bun:test";
import { hostAllowed, isInternalAddress, normalizePattern } from "../src/scope";

describe("isInternalAddress", () => {
  test.each([
    "127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "100.64.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "0.0.0.0",
    "::1",
    "fd00::1",
    "fe80::1",
    "::ffff:10.0.0.1",
  ])("%s is internal", (ip) => expect(isInternalAddress(ip)).toBe(true));
  test.each(["93.184.216.34", "203.0.113.10", "2606:4700::1"])("%s is public", (ip) =>
    expect(isInternalAddress(ip)).toBe(false),
  );
});

describe("patterns", () => {
  test("normalises hostnames, wildcards and IDN", () => {
    expect(normalizePattern("App.Lab.Test.")).toBe("app.lab.test");
    expect(normalizePattern("*.Example.com")).toBe("*.example.com");
    expect(normalizePattern("bücher.example")).toBe("xn--bcher-kva.example");
    expect(normalizePattern("1.2.3.4")).toBe("1.2.3.4");
  });
  test.each(["*.com", "*.1.2.3.4", "a b.com", "http://x.com", "x.com/path", "*", "", "-x.com"])(
    "refuses %p",
    (p) => expect(normalizePattern(p)).toBeNull(),
  );
  test("a wildcard covers subdomains only, never the apex or a look-alike", () => {
    expect(hostAllowed("a.example.com", ["*.example.com"])).toBe(true);
    expect(hostAllowed("example.com", ["*.example.com"])).toBe(false);
    expect(hostAllowed("evil-example.com", ["*.example.com"])).toBe(false);
    expect(hostAllowed("app.lab.test.evil.com", ["app.lab.test"])).toBe(false);
    expect(hostAllowed("APP.lab.test.", ["app.lab.test"])).toBe(true);
  });
});
