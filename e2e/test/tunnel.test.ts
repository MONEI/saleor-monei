import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startTunnels } from "../scripts/tunnel.ts";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("node:fs/promises", () => ({ mkdir: vi.fn(), writeFile: vi.fn() }));
vi.mock("node:timers/promises", () => ({
  setTimeout: (delay: number) => new Promise((resolve) => setTimeout(resolve, delay)),
}));

const appUrl = "https://app-fixture.trycloudflare.com";
const storefrontUrl = "https://storefront-fixture.trycloudflare.com";
const registered = "Registered tunnel connection";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("E2E_PROJECT", "tunnel-fixture");
  vi.mocked(execFileSync).mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function mockDocker(reply: (args: string[]) => string) {
  vi.mocked(execFileSync).mockImplementation((file, args) => {
    expect(file).toBe("docker");
    expect(args?.slice(0, 5)).toEqual(["compose", "-p", "tunnel-fixture", "--profile", "e2e"]);
    return reply(args!.slice(5));
  });
}

function getRecreationCommands() {
  return vi.mocked(execFileSync).mock.calls
    .flatMap(([, args]) => args?.includes("--force-recreate") ? [args.slice(5)] : []);
}

it("recreates the rate-limited storefront tunnel without restarting the registered app tunnel", async () => {
  let recreated = false;
  mockDocker((args) => {
    if (args.includes("--force-recreate")) recreated = true;
    if (args[0] !== "logs") return "";
    if (args.at(-1) === "cloudflared") return `${appUrl}\n${registered}`;
    return recreated ? `${storefrontUrl}\n${registered}` : "Quick tunnel request returned HTTP 429";
  });

  const started = expect(startTunnels()).resolves.toEqual({ publicBaseUrl: appUrl, storefrontUrl });
  await vi.advanceTimersByTimeAsync(14_999);
  expect(recreated).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await started;
  expect(getRecreationCommands()).toEqual([
    ["up", "-d", "--no-deps", "--force-recreate", "cloudflared-storefront"],
  ]);
});

it("fails after bounded retries when a URL never registers and masks both diagnostic hosts", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  mockDocker((args) => {
    if (args[0] !== "logs") return "";
    if (args.at(-1) === "cloudflared") return `${appUrl}\n${registered}`;
    return `${storefrontUrl}\nUnable to reach the edge for STOREFRONT-FIXTURE.trycloudflare.com`;
  });

  const rejected = expect(startTunnels()).rejects.toThrow("Timed out waiting for the Cloudflare quick tunnels");
  await vi.runAllTimersAsync();
  await rejected;
  expect(getRecreationCommands()).toHaveLength(3);
  expect(error).toHaveBeenNthCalledWith(1, `[cloudflared] Last log lines:\nhttps://[masked]\n${registered}`);
  expect(error).toHaveBeenNthCalledWith(
    2,
    "[cloudflared-storefront] Last log lines:\nhttps://[masked]\nUnable to reach the edge for [masked]",
  );
});
