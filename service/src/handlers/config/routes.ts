import { randomUUID } from "node:crypto";
import type { SaleorApp } from "@saleor/app-sdk/saleor-app";
import { z } from "zod";
import type { createSecrets } from "../../crypto/secrets.ts";
import type { createChannels } from "../../db/channels.ts";
import type { createConfigs, Mode } from "../../db/configs.ts";
import { isWriteConflict } from "../../db/conflicts.ts";
import type { createInstallations } from "../../db/installations.ts";
import { log } from "../../log.ts";
import { verifyManualKey } from "../../monei/manualCredential.ts";
import { orderIdPrefix } from "../../orderId.ts";
import { readChannels } from "../../saleor/channels.ts";
import type { SaleorClient } from "../../saleor/client.ts";
import type { getDashboardInstallation } from "../../saleor/jwt.ts";
import { createApplePayDomainHandler } from "./apple-pay-domain.ts";
import { requireDashboardInstallation } from "./dashboard.ts";
import { fail, respondJson, readBody } from "./http.ts";
import { configFields } from "./input.ts";

const configInput = configFields.extend({
  key: z.string().trim().min(1).max(512),
});
const createInput = configInput.extend({ orderIdPrefix: orderIdPrefix.default("") });
const updateInput = configInput.partial();
const channelInput = z.strictObject({
  channelId: z.string().min(1).max(255),
  configId: z.uuid().nullable(),
});
const resolutionInput = z.strictObject({ action: z.enum(["keep", "delete"]) });

type Dashboard = NonNullable<Awaited<ReturnType<typeof getDashboardInstallation>>>;
type Config = NonNullable<Awaited<ReturnType<ReturnType<typeof createConfigs>["get"]>>>;
type Route = (request: Request, dashboard: Dashboard, id: string) => Promise<Response>;

function respondNoContent() {
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

export function createConfigHandler({
  apl,
  configs,
  channels,
  installations,
  secrets,
  saleor,
  canConnect,
}: {
  apl: SaleorApp["apl"];
  configs: ReturnType<typeof createConfigs>;
  channels: ReturnType<typeof createChannels>;
  installations: ReturnType<typeof createInstallations>;
  secrets: ReturnType<typeof createSecrets>;
  saleor: SaleorClient;
  canConnect: boolean;
}) {
  async function buildConfigView(
    configId: string,
    {
      name,
      mode,
      methods,
      orderIdPrefix,
      credentials,
      connectAttemptId,
      connectSummary,
    }: Pick<
      Config,
      | "name"
      | "mode"
      | "methods"
      | "orderIdPrefix"
      | "credentials"
      | "connectAttemptId"
      | "connectSummary"
    >,
  ) {
    const credential = credentials[mode];
    return {
      configId,
      name,
      mode,
      methods,
      orderIdPrefix,
      connectAttemptId,
      connectSummary,
      credential: credential && {
        type: credential.secret ? "connect" : "manual",
        mode,
        accountId: credential.accountId,
        keyLast4: (await secrets.decrypt(credential.key)).slice(-4),
      },
    };
  }

  async function readManualCredential(key: string, mode: Mode) {
    const result = await verifyManualKey(key, mode).then(
      (accountId) => ({ accountId }),
      (error: Error) => ({ error: error.message }),
    );
    if ("error" in result) return result;
    return { credential: { accountId: result.accountId, key: await secrets.encrypt(key) } };
  }

  const list: Route = async (_request, dashboard) => {
    const { installationId, installation, saleorApiUrl, token } = dashboard;
    const [entries, mappings, saleorChannels] = await Promise.all([
      configs.list(installationId),
      channels.list(installationId),
      readChannels(saleor, { saleorApiUrl, token }).catch(() => undefined),
    ]);
    if (!saleorChannels) return fail(502, "Could not load Saleor channels.");

    const activeConfigs = new Set(entries.map(({ configId }) => configId));
    return respondJson({
      canConnect,
      needsConfirmation: installation.needsConfirmation,
      discardingConfigs: installation.discardingConfigs === true,
      configs: await Promise.all(entries.map((entry) => buildConfigView(entry.configId, entry))),
      channels: saleorChannels,
      mappings: mappings.filter(({ configId }) => activeConfigs.has(configId)),
    });
  };

  const get: Route = async (_request, { installationId }, id) => {
    const config = await configs.getActive(installationId, id);
    if (!config) return fail(404, "Configuration not found.");
    return respondJson(await buildConfigView(id, config));
  };

  const create: Route = async (request, { installationId, installation }) => {
    const input = await readBody(request, createInput);
    if (!input) return fail(400, "Invalid configuration.");
    const { key, ...fields } = input;
    const result = await readManualCredential(key, fields.mode);
    if ("error" in result) return fail(400, result.error);

    const id = randomUUID();
    const config = {
      ...fields,
      credentials: { [fields.mode]: result.credential },
    };
    await configs.create(
      installationId,
      id,
      config,
      installations.buildWriteCheck(installationId, installation),
    );
    return respondJson(await buildConfigView(id, config), 201);
  };

  const update: Route = async (request, { installationId, installation }, id) => {
    const stored = await configs.getActive(installationId, id);
    if (!stored) return fail(404, "Configuration not found.");
    const input = await readBody(request, updateInput);
    if (!input || !Object.keys(input).length) return fail(400, "Invalid configuration.");

    const { key, ...fields } = input;
    const mode = fields.mode ?? stored.mode;
    const check = installations.buildWriteCheck(installationId, installation);
    if (key) {
      const result = await readManualCredential(key, mode);
      if ("error" in result) return fail(400, result.error);
      await configs.update(
        installationId,
        id,
        {
          ...fields,
          mode,
          credentials: { [mode]: result.credential },
        },
        check,
      );
    } else {
      if (!stored.credentials[mode])
        return fail(400, "An API key is required for the selected mode.");
      await configs.update(installationId, id, fields, check);
    }
    return respondNoContent();
  };

  const remove: Route = async (_request, { installationId, installation }, id) => {
    const config = await configs.get(installationId, id);
    if (!config) return fail(404, "Configuration not found.");
    const check = installations.buildWriteCheck(installationId, installation);
    if (config.deletedAt === undefined) await configs.softDelete(installationId, id, check);
    for (const mapping of await channels.list(installationId)) {
      if (mapping.configId !== id) continue;
      try {
        await channels.remove(installationId, mapping.channelId, id, check);
      } catch (error) {
        // A concurrent remap wins over cleanup of the previous mapping.
        if (
          !isWriteConflict(error) ||
          (await channels.get(installationId, mapping.channelId)) === id
        ) {
          throw error;
        }
      }
    }
    return respondNoContent();
  };

  const mapChannel: Route = async (request, { installationId, installation, saleorApiUrl, token }) => {
    const input = await readBody(request, channelInput);
    if (!input) return fail(400, "Invalid channel mapping.");
    const { channelId, configId } = input;
    const check = installations.buildWriteCheck(installationId, installation);
    if (configId === null) {
      const current = await channels.get(installationId, channelId);
      if (current) await channels.remove(installationId, channelId, current, check);
      return respondNoContent();
    }

    const config = await configs.getActive(installationId, configId);
    if (!config) return fail(404, "Configuration not found.");
    const saleorChannels = await readChannels(saleor, { saleorApiUrl, token }).catch(() => undefined);
    if (!saleorChannels) return fail(502, "Could not load Saleor channels.");
    if (!saleorChannels.some(({ id }) => id === channelId)) return fail(404, "Channel not found.");
    await channels.set(installationId, channelId, configId, check);
    return respondNoContent();
  };

  const resolveReinstall: Route = async (request, { installationId, installation }) => {
    const body = await readBody(request, resolutionInput);
    if (!body) return fail(400, "Invalid reinstall action.");
    if (!installation.needsConfirmation) return respondNoContent();

    if (body.action === "delete") {
      // Claim the destructive choice before any write, so only that choice can be retried.
      await installations.startDiscard(installationId, installation);
      const check = installations.buildWriteCheck(installationId, installation, { discarding: true });
      for (const { channelId, configId } of await channels.list(installationId)) {
        await channels.remove(installationId, channelId, configId, check);
      }
      for (const { configId } of await configs.list(installationId)) {
        await configs.softDelete(installationId, configId, check);
      }
    }
    await installations.confirm(installationId, installation, { discarded: body.action === "delete" });
    return respondNoContent();
  };

  const routes = new Map<string, Route>([
    ["GET /", list],
    ["POST /", create],
    ["GET /:id", get],
    ["PATCH /:id", update],
    ["DELETE /:id", remove],
    ["POST /:id/apple-pay-domain", createApplePayDomainHandler(configs, secrets)],
    ["PUT /channels", mapChannel],
    ["POST /reinstall", resolveReinstall],
  ]);

  return async (request: Request, suffix: string) => {
    const [, candidate, action = ""] = /^\/([^/]+)(\/[^/]+)?$/.exec(suffix) ?? [];
    const id = z.uuid().safeParse(candidate).data;
    const path = id ? `/:id${action}` : suffix || "/";
    const handler = routes.get(`${request.method} ${path}`);
    if (!handler) return fail(404, "Not found.");

    let installationId: string | undefined;
    try {
      const dashboard = await requireDashboardInstallation(
        request,
        apl,
        installations,
        { allowUnconfirmed: request.method === "GET" || handler === resolveReinstall },
      );
      if (dashboard instanceof Response) return dashboard;
      installationId = dashboard.installationId;
      return await handler(request, dashboard, id ?? "");
    } catch (error) {
      if (isWriteConflict(error))
        return fail(409, "The configuration changed. Reload and try again.");
      log("error", "config_request_failed", { installationId, configId: id }, error);
      return fail(500, "Could not complete the configuration request.");
    }
  };
}
