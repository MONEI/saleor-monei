import { randomUUID } from "node:crypto";
import { Connect } from "@monei-js/node-sdk";
import { z } from "zod";
import { fail, respondJson, readBody } from "../handlers/config/http.ts";
import { configFields } from "../handlers/config/input.ts";
import { log } from "../log.ts";
import { hashConnectValue, type ConnectService } from "./service.ts";

const startInput = z.union([
  z.strictObject({ configId: z.uuid() }),
  z.strictObject({ config: configFields }),
]);

export function createConnectStartHandler(service: ConnectService) {
  return async (request: Request) => {
    if (request.method !== "POST") return fail(405, "Use POST to start Connect.");

    const ids: { installationId?: string; configId?: string } = {};
    try {
      const dashboard = await service.requireDashboard(request);
      if (dashboard instanceof Response) return dashboard;
      const { installationId, installation: { appId, signingKeys } } = dashboard;
      ids.installationId = installationId;
      const input = await readBody(request, startInput);
      if (!input) return fail(400, "Invalid configuration.");

      const configId = "configId" in input ? input.configId : randomUUID();
      ids.configId = configId;
      const draft = "config" in input ? input.config : undefined;
      if (!draft) {
        const config = await service.configs.getActive(installationId, configId);
        if (!config) return fail(404, "Configuration not found.");
      }

      const { env, redirectUri } = service;
      const {
        url: brokerUrl,
        state,
        verifier,
      } = Connect.start("saleor", redirectUri, env.MONEI_CONNECT_URL);
      await service.states.create(state, {
        installationId,
        appId,
        signingKeys,
        configId,
        draft,
        verifier,
        brokerUrl,
      });
      const url = new URL(`${env.PUBLIC_BASE_URL}/api/connect/begin`);
      url.searchParams.set("state", state);
      return respondJson({ url: url.pathname + url.search, configId, attemptId: hashConnectValue(state) });
    } catch (error) {
      log("error", "connect_start_failed", ids, error);
      return fail(500, "Could not start Connect with MONEI.");
    }
  };
}
