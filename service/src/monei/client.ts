import { Monei } from "@monei-js/node-sdk";
import { Deadline } from "../deadline.ts";
import { buildMoneiUserAgent } from "./userAgent.ts";

// Create one factory per request to share its budget without retaining merchant keys globally.
export function createMoneiClients(event?: unknown, deadline = new Deadline()) {
  const clients = new Map<string, Monei>();
  const userAgent = buildMoneiUserAgent(event);

  return function getClientForKey(key: string): Monei {
    const cached = clients.get(key);
    if (cached) return cached;

    const monei = new Monei(key, { userAgent, maxRedirects: 0 });
    const transforms = monei.client.defaults.transformResponse ?? [];
    monei.client.defaults.transformResponse = [
      ...[transforms].flat(),
      (body: unknown, _headers, status) => {
        // The SDK builds ApiException from the body alone, so retain the HTTP status there.
        if (status && status >= 400 && body && typeof body === "object" && !Array.isArray(body)) {
          return { ...body, statusCode: status };
        }
        return body;
      },
    ];
    monei.client.interceptors.request.use((request) => {
      const signal = deadline.createSignal();
      request.signal =
        request.signal instanceof AbortSignal ? AbortSignal.any([request.signal, signal]) : signal;
      return request;
    });
    clients.set(key, monei);
    return monei;
  };
}
