// The package surface: workers run only on cloud providers, so the local child-process
// provisioner is reachable only through `./testing`; and the worker bundle builds from the
// package's own entry point.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { buildRunnerBundle } from "../src/provision/bundle";
import { ROOT } from "./helpers";

const pkg = (await Bun.file(join(ROOT, "package.json")).json()) as {
  exports: Record<string, string>;
};

describe("package exports", () => {
  test("every export resolves to a file", async () => {
    for (const path of Object.values(pkg.exports))
      expect(await Bun.file(join(ROOT, path)).exists()).toBe(true);
  });

  test("only ./testing exports LocalProvisioner", async () => {
    for (const [name, path] of Object.entries(pkg.exports)) {
      const mod = (await import(join(ROOT, path))) as Record<string, unknown>;
      const has = "LocalProvisioner" in mod || "localWorkerEnv" in mod;
      expect({ name, has }).toEqual({ name, has: name === "./testing" });
    }
  });

  test("no main entry point offers a local provider", async () => {
    for (const [name, path] of Object.entries(pkg.exports)) {
      if (name.startsWith("./testing")) continue;
      const text = await Bun.file(join(ROOT, path)).text();
      expect({ name, local: /localProvisioner|"local"/.test(text) }).toEqual({
        name,
        local: false,
      });
    }
  });
});

test("the worker bundle builds from the package's entry point", async () => {
  const bundle = await buildRunnerBundle();
  expect(bundle.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(bundle.bytes.length).toBeGreaterThan(10_000);
  expect(new TextDecoder().decode(bundle.bytes)).not.toContain("LocalProvisioner");
});
