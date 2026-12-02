import { z } from "zod";
import { log } from "../log.ts";
import { connectFailed } from "./messages.ts";
import { renderConnectPage } from "./page.ts";
import {
  getCallbackFailure,
  connectState,
  hashConnectValue,
  getNonceCookieName,
  type ConnectService,
} from "./service.ts";

const authorizationCode = z.string().min(1).max(2048);

export function createConnectCallbackHandler(service: ConnectService) {
  const origin = new URL(service.env.PUBLIC_BASE_URL).origin;
  return async (request: Request) => {
    if (request.method !== "GET") {
      return renderConnectPage({
        state: "refused",
        message: "This Connect link is invalid.",
        status: 405,
      });
    }

    const params = new URL(request.url).searchParams;
    const state = connectState.safeParse(params.get("state")).data;
    if (!state) {
      return renderConnectPage({
        state: "refused",
        message: "This Connect link is invalid.",
        status: 400,
      });
    }
    const cookie = getNonceCookieName(state);
    const prefix = `${cookie}=`;
    const nonce = request.headers
      .get("cookie")
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(prefix))
      ?.slice(prefix.length);
    if (!connectState.safeParse(nonce).success || !nonce) {
      return renderConnectPage({
        state: "refused",
        message: "Return to the browser that opened Connect and start again.",
        status: 403,
      });
    }

    let hasConsumedState = false;
    function finish(page: Omit<Parameters<typeof renderConnectPage>[0], "script">) {
      const response = renderConnectPage({
        ...page,
        script: hasConsumedState && page.state !== "connected"
          ? `
const message = document.getElementById("status").innerText.replace(/\\s+/g, " ").trim();
window.opener?.postMessage(
  { type: ${JSON.stringify(connectFailed)}, state: ${JSON.stringify(state)}, message },
  ${JSON.stringify(origin)},
);
`
          : undefined,
      });
      if (hasConsumedState) {
        response.headers.set(
          "set-cookie",
          `${cookie}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
        );
      }
      return response;
    }

    let ids: { installationId: string; configId: string } | undefined;
    try {
      const attempt = await service.states.consume(state, hashConnectValue(nonce));
      if (!attempt) {
        return finish({
          state: "refused",
          message: "This Connect session is expired, already used, or belongs to another browser.",
          status: 403,
        });
      }
      ids = { installationId: attempt.installationId, configId: attempt.configId };
      hasConsumedState = true;
      if (params.has("error")) {
        return finish({
          state: "failed",
          message:
            params.get("error") === "access_denied"
              ? "Access was denied. Start Connect again to retry."
              : "MONEI could not authorize this connection. Start Connect again.",
          status: 400,
        });
      }
      const code = authorizationCode.safeParse(params.get("code")).data;
      if (!code) {
        return finish({
          state: "refused",
          message: "The authorization code is missing. Start Connect again.",
          status: 400,
        });
      }
      const { isConnected, lines } = await service.complete(attempt, state, code);
      return finish({
        state: isConnected ? "connected" : "failed",
        lines,
        status: isConnected ? 200 : 502,
      });
    } catch (error) {
      const failure = getCallbackFailure(error);
      if (failure.status === 500) {
        log("error", "connect_callback_failed", ids ?? {}, error);
      }
      return finish({ state: "failed", message: failure.message, status: failure.status });
    }
  };
}
