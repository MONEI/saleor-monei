import { actions, type AppBridge } from "@saleor/app-sdk/app-bridge";
import { useEffect, useState } from "react";
import {
  connectFailed,
  connectLifetimeSeconds,
  dashboardToken,
  requestDashboardToken,
} from "../src/connect/messages.ts";
import type { ConfigFields } from "../src/handlers/config/input.ts";
import type { Config } from "./main.tsx";

type StartInput = { configId: string } | { config: ConfigFields };
type Attempt = {
  popup: Window;
  url: URL;
  configId: string;
  attemptId: string;
  creating: boolean;
  expiresAt: number;
};

const appBase = new URL("./", window.location.href);

export function useConnect(
  bridge: AppBridge | undefined,
  request: typeof fetch | undefined,
  onComplete: (config: Config, options: { created: boolean }) => void,
  onError: (message: string) => void,
) {
  const [attempt, setAttempt] = useState<Attempt>();
  const [isOpening, setIsOpening] = useState(false);
  const [resultMessage, setResultMessage] = useState<string>();

  async function start(input: StartInput) {
    if (!request || isOpening || attempt) return;
    setResultMessage(undefined);
    onError("");

    // Reserve the popup while handling the click so the browser allows it to open.
    const popup = window.open("", "_blank");
    if (!popup) {
      onError("Allow popups for this app to connect to MONEI.");
      return;
    }

    setIsOpening(true);
    try {
      const response = await request(new URL("api/connect/start", appBase), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.error ?? "Could not start Connect with MONEI.");
      }
      const { url, configId, attemptId } = (await response.json()) as {
        url: string;
        configId: string;
        attemptId: string;
      };
      setAttempt({
        popup,
        url: new URL(url, appBase),
        configId,
        attemptId,
        creating: "config" in input,
        expiresAt: Date.now() + connectLifetimeSeconds * 1000,
      });
    } catch (error) {
      popup.close();
      onError(error instanceof Error ? error.message : "Could not start Connect with MONEI.");
    } finally {
      setIsOpening(false);
    }
  }

  useEffect(() => {
    if (!attempt || !request || !bridge) return;
    const { popup, url, configId, attemptId, creating: isCreating, expiresAt } = attempt;
    const origin = appBase.origin;
    const state = url.searchParams.get("state");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let hasRequestedToken = false;

    async function receive(event: MessageEvent) {
      const data = event.data;
      if (event.origin !== origin || event.source !== popup || data?.state !== state) return;
      if (data.type === connectFailed && typeof data.message === "string") {
        onError(data.message);
        setAttempt(undefined);
      } else if (data.type === requestDashboardToken && !hasRequestedToken && bridge) {
        hasRequestedToken = true;
        // Request a fresh token without waiting for the SDK's full acknowledgement timeout.
        await Promise.race([
          bridge.dispatch(actions.NotifyReady()).catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
        ]);
        if (controller.signal.aborted) return;
        const { token, saleorApiUrl } = bridge.getState();
        if (!token) return;
        popup.postMessage({ type: dashboardToken, state, token, saleorApiUrl }, origin);
      }
    }

    async function poll() {
      if (controller.signal.aborted || !request) return;
      const response = await request(new URL(`api/config/${configId}`, appBase), {
        signal: controller.signal,
      }).catch(() => undefined);
      const config = response?.ok
        ? ((await response.json().catch(() => undefined)) as Config | undefined)
        : undefined;
      if (controller.signal.aborted) return;
      if (config?.connectAttemptId === attemptId) {
        onComplete(config, { created: isCreating });
        setResultMessage(config.connectSummary ?? "MONEI credentials saved.");
        setAttempt(undefined);
      } else if (Date.now() >= expiresAt) {
        onError("The connection could not be confirmed. Check the MONEI window or try again.");
        setAttempt(undefined);
      } else {
        timer = setTimeout(() => void poll(), 3000);
      }
    }

    if (popup.closed) {
      onError("Open the MONEI window again to finish connecting.");
      setAttempt(undefined);
      return;
    }
    window.addEventListener("message", receive);
    popup.location.href = url.href;
    timer = setTimeout(() => void poll(), 3000);
    return () => {
      controller.abort();
      window.removeEventListener("message", receive);
      clearTimeout(timer);
    };
  }, [attempt, bridge, request, onComplete, onError]);

  return {
    start,
    opening: isOpening,
    pending: attempt !== undefined,
    resultMessage,
    dismiss: () => setAttempt(undefined),
  };
}
