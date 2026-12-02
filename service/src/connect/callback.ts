import { z } from "zod";
import { log } from "../log.ts";
import { connectFailed } from "./messages.ts";
import {
  getCallbackFailure,
  renderConnectPage,
  connectState,
  hashConnectValue,
  getNonceCookieName,
  type ConnectService,
} from "./service.ts";

const authorizationCode = z.string().min(1).max(2048);

export function createConnectCallbackHandler(service: ConnectService) {
  const origin = new URL(service.env.PUBLIC_BASE_URL).origin;
  return async (request: Request) => {
    if (request.method !== "GET")
      return renderConnectPage("This Connect link is invalid.", undefined, 405);

    const params = new URL(request.url).searchParams;
    const state = connectState.safeParse(params.get("state")).data;
    if (!state) return renderConnectPage("This Connect link is invalid.", undefined, 400);
    const cookie = getNonceCookieName(state);
    const prefix = `${cookie}=`;
    const nonce = request.headers
      .get("cookie")
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(prefix))
      ?.slice(prefix.length);
    if (!connectState.safeParse(nonce).success || !nonce) {
      return renderConnectPage(
        "Return to the browser that opened Connect and start again.",
        undefined,
        403,
      );
    }

    let hasConsumedState = false;
    function finish(message: string, status: number) {
      const response = renderConnectPage(
        message,
        hasConsumedState && status >= 400
          ? `
window.opener?.postMessage(
  { type: ${JSON.stringify(connectFailed)}, state: ${JSON.stringify(state)}, message: document.getElementById("status").textContent },
  ${JSON.stringify(origin)},
);
`
          : undefined,
        status,
      );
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
      if (!attempt)
        return finish(
          "This Connect session is expired, already used, or belongs to another browser.",
          403,
        );
      ids = { installationId: attempt.installationId, configId: attempt.configId };
      hasConsumedState = true;
      if (params.has("error")) {
        return finish(
          params.get("error") === "access_denied"
            ? "MONEI authorization was declined."
            : "MONEI could not authorize this connection. Start Connect again.",
          400,
        );
      }
      const code = authorizationCode.safeParse(params.get("code")).data;
      if (!code)
        return finish("MONEI did not return an authorization code. Start Connect again.", 400);
      await service.complete(attempt, state, code);
      return finish("Your MONEI credentials are saved. Return to the Saleor dashboard.", 200);
    } catch (error) {
      const failure = getCallbackFailure(error);
      if (failure.status === 500) {
        log("error", "connect_callback_failed", ids ?? {}, error);
      }
      return finish(failure.message, failure.status);
    }
  };
}
