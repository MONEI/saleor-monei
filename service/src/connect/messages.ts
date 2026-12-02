import type { Mode } from "../db/configs.ts";

export const requestDashboardToken = "monei-connect:request-token";
export const dashboardToken = "monei-connect:token";
export const connectFailed = "monei-connect:failed";
export const connectLifetimeSeconds = 15 * 60;

export type ConnectLine = { mode: Mode; problem?: string };

export function getConnectLineText({ mode, problem }: ConnectLine) {
  const label = mode === "test" ? "Test" : "Live";
  return problem ? `${label}: ${problem}` : `${label} connected.`;
}
