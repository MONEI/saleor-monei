import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";
import { afterEach, beforeEach, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/scan-logs.ts", import.meta.url));
const key = "pk" + "_test_e2e_fixture";
const buyer = { email: "checkout@example.test", password: "buyer-password-fixture" };
const appHost = "app-tunnel.example.test";
const storefrontHost = "storefront-tunnel.example.test";
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "saleor-scan-test-"));
  mkdirSync(join(directory, ".generated"));
  writeFileSync(
    join(directory, ".generated/seed.json"),
    JSON.stringify({ buyer, staff: { password: "staff-password-fixture" } }),
  );
  writeFileSync(
    join(directory, ".generated/app.env"),
    `PUBLIC_BASE_URL=https://${appHost}\nE2E_STOREFRONT_URL=https://${storefrontHost}\n`,
  );
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

function scan(logs = "", args: string[] = []) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: directory,
    env: { ...process.env, MONEI_TEST_API_KEY: key },
    input: logs,
    encoding: "utf8",
  });
}

function writeTrace(content: string) {
  mkdirSync(join(directory, "test-results"));
  writeFileSync(join(directory, "test-results/trace.zip"), zipSync({ "test.trace": Buffer.from(content) }));
}

it("fails for app log leaks and masks the test key, buyer email and both tunnel hosts in the output", () => {
  const { status, stdout, stderr } = scan(`Log line ${key} ${buyer.email} ${appHost} ${storefrontHost}`);
  expect(status).toBe(1);
  expect(stdout).toContain("Log line [masked] [masked] [masked] [masked]");
  expect(stderr).toContain("App logs contain: MONEI test API key, buyer email, app tunnel host, storefront tunnel host");
});

it("masks a Saleor quick tunnel and the test key in remote runner output before seeding", () => {
  rmSync(join(directory, ".generated"), { recursive: true });
  const { status, stdout } = scan(`Setup failed for https://saleor-fixture.trycloudflare.com with ${key}`, ["--runner"]);
  expect(status).toBe(0);
  expect(stdout).toBe("[e2e] Setup failed for https://[masked] with [masked]\n");
});

it("allows trace URLs for the app and storefront tunnels", () => {
  writeTrace(`Navigated from https://${storefrontHost} to https://${appHost}`);
  expect(scan().status).toBe(0);
});

it("detects the MONEI test key inside a compressed trace", () => {
  writeTrace(`An API request used ${key}`);
  const { status, stdout, stderr } = scan();
  expect(status).toBe(1);
  expect(stderr).toContain("Playwright artifacts contain: MONEI test API key");
  expect(stdout + stderr).not.toContain(key);
});

it("detects the buyer password in the HTML report's embedded ZIP", () => {
  const data = zipSync({ "test.json": Buffer.from(JSON.stringify({ error: buyer.password })) });
  mkdirSync(join(directory, "playwright-report"));
  writeFileSync(
    join(directory, "playwright-report/index.html"),
    `<template id="playwrightReportBase64">data:application/zip;base64,${Buffer.from(data).toString("base64")}</template>`,
  );
  const { status, stdout, stderr } = scan();
  expect(status).toBe(1);
  expect(stderr).toContain("Playwright artifacts contain: buyer password");
  expect(stdout + stderr).not.toContain(buyer.password);
});
