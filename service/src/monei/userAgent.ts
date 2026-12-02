import app from "../../package.json" with { type: "json" };
import { z } from "zod";

const version = z
  .string()
  .regex(/^[\w.+-]{1,80}$/)
  .catch("unknown");
const saleorEvent = z.object({ version }).catch({ version: "unknown" });

export function buildMoneiUserAgent(event?: unknown): string {
  return `MONEI/Saleor/${app.version} (Saleor v${saleorEvent.parse(event).version}; Node v${process.versions.node})`;
}
