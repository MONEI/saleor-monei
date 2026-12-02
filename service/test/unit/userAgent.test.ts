import { expect, it } from "vitest";
import { buildMoneiUserAgent } from "../../src/monei/userAgent.ts";

it("identifies older Saleor webhook payloads with no version as unknown", () => {
  expect(buildMoneiUserAgent({})).toBe(`MONEI/Saleor/1.0.0 (Saleor vunknown; Node ${process.version})`);
});
