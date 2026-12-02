import { randomBytes } from "node:crypto";
import { SALEOR_API_URL_HEADER, SALEOR_AUTHORIZATION_BEARER_HEADER } from "@saleor/app-sdk/headers";
import { z } from "zod";
import { fail, respondJson, readBody } from "../handlers/config/http.ts";
import { log } from "../log.ts";
import {
  connectFailed,
  connectLifetimeSeconds,
  dashboardToken,
  requestDashboardToken,
} from "./messages.ts";
import { connectPageTitles, renderConnectPage } from "./page.ts";
import { connectState, hashConnectValue, getNonceCookieName, type ConnectService } from "./service.ts";

const beginInput = z.strictObject({ state: connectState });

export function createConnectBeginHandler(service: ConnectService) {
  const origin = new URL(service.env.PUBLIC_BASE_URL).origin;
  return async (request: Request) => {
    if (request.method === "GET") {
      const state = connectState.safeParse(new URL(request.url).searchParams.get("state")).data;
      if (!state) {
        return renderConnectPage({
          state: "refused",
          message: "This Connect link is invalid.",
          status: 400,
        });
      }
      return renderConnectPage({
        state: "waiting",
        message: "Waiting for the Saleor dashboard…",
        script: `
const origin = ${JSON.stringify(origin)};
const state = ${JSON.stringify(state)};
const opener = window.opener;
const status = document.getElementById("status");
const titles = ${JSON.stringify(connectPageTitles)};
function fail(message, pageState = "failed") {
  const card = document.querySelector("main");
  card.dataset.state = pageState;
  card.querySelector("h1").textContent = titles[pageState];
  document.title = titles[pageState] + " · MONEI";
  status.textContent = message;
  opener?.postMessage({ type: ${JSON.stringify(connectFailed)}, state, message }, origin);
}
async function receive(event) {
  const data = event.data;
  if (event.origin !== origin || event.source !== opener ||
      data?.type !== ${JSON.stringify(dashboardToken)} || data.state !== state) return;
  window.removeEventListener("message", receive);
  clearTimeout(timer);
  try {
    const response = await fetch(window.location.pathname, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ${JSON.stringify(SALEOR_AUTHORIZATION_BEARER_HEADER)}: data.token,
        ${JSON.stringify(SALEOR_API_URL_HEADER)}: data.saleorApiUrl,
      },
      body: JSON.stringify({ state }),
    });
    const result = await response.json();
    if (!response.ok) return fail(result.error, response.status === 403 ? "refused" : "failed");
    window.location.replace(result.url);
  } catch {
    fail("Could not contact the Saleor app. Start Connect again.");
  }
}
let timer;
if (!opener || opener.closed) {
  fail("Start Connect from the Saleor dashboard.");
} else {
  window.addEventListener("message", receive);
  timer = setTimeout(() => {
    window.removeEventListener("message", receive);
    fail("The Saleor dashboard did not respond. Start Connect again.");
  }, 12000);
  opener.postMessage({ type: ${JSON.stringify(requestDashboardToken)}, state }, origin);
}
`,
      });
    }
    if (request.method !== "POST") return fail(405, "Use GET or POST to open Connect.");

    let installationId: string | undefined;
    try {
      const dashboard = await service.requireDashboard(request);
      if (dashboard instanceof Response) return dashboard;
      installationId = dashboard.installationId;
      const input = await readBody(request, beginInput);
      if (!input) return fail(400, "Invalid Connect link.");
      const { state } = input;
      const nonce = randomBytes(32).toString("base64url");
      const url = await service.states.authorizeBrowser(
        installationId,
        dashboard.installation,
        state,
        hashConnectValue(nonce),
      );
      if (!url)
        return fail(403, "This Connect link is expired, used, or belongs to another installation.");

      const response = respondJson({ url });
      response.headers.set(
        "set-cookie",
        `${getNonceCookieName(state)}=${nonce}; Path=/; Max-Age=${connectLifetimeSeconds}; HttpOnly; Secure; SameSite=Lax`,
      );
      return response;
    } catch (error) {
      log("error", "connect_begin_failed", { installationId }, error);
      return fail(500, "Could not open Connect with MONEI.");
    }
  };
}
