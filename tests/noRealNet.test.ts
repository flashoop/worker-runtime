import { expect, test } from "bun:test";
import {
  realAnthropicAttempts,
  realAwsAttempts,
  realCloudAttempts,
  realGcpAttempts,
  realVultrAttempts,
} from "../src/testing/noRealNet";

test("tests can never reach a real cloud API or the real Anthropic API", async () => {
  await expect(fetch("https://api.vultr.com/v2/instances")).rejects.toThrow("real Vultr API");
  await expect(fetch("https://ec2.us-east-1.amazonaws.com/", { method: "POST" })).rejects.toThrow(
    "real AWS API",
  );
  await expect(fetch("https://oauth2.googleapis.com/token", { method: "POST" })).rejects.toThrow(
    "real Google Cloud API",
  );
  await expect(
    fetch(new Request("https://compute.googleapis.com/compute/v1/projects/p/aggregated/instances")),
  ).rejects.toThrow("real Google Cloud API");
  await expect(fetch("https://api.anthropic.com/v1/messages", { method: "POST" })).rejects.toThrow(
    "real Anthropic API",
  );
  expect(realVultrAttempts.at(-1)).toContain("vultr.com");
  expect(realAwsAttempts.at(-1)).toContain("amazonaws.com");
  expect(realGcpAttempts.at(-1)).toContain("googleapis.com");
  expect(realAnthropicAttempts.at(-1)).toContain("anthropic.com");
  expect(realCloudAttempts.length).toBeGreaterThanOrEqual(4);
});
