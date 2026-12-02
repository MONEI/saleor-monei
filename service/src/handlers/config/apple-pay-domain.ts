import { ApiException } from "@monei-js/node-sdk";
import { z } from "zod";
import type { createSecrets } from "../../crypto/secrets.ts";
import type { createConfigs } from "../../db/configs.ts";
import { createMoneiClients } from "../../monei/client.ts";
import { fail, respondJson, readBody } from "./http.ts";

const domainInput = z.strictObject({ domainName: z.string().trim().pipe(z.hostname()) });

export function createApplePayDomainHandler(
  configs: ReturnType<typeof createConfigs>,
  secrets: ReturnType<typeof createSecrets>,
) {
  return async (request: Request, { installationId }: { installationId: string }, id: string) => {
    const input = await readBody(request, domainInput);
    if (!input) return fail(400, "Enter a storefront hostname without a scheme, port or path.");

    const config = await configs.getActive(installationId, id);
    if (!config) return fail(404, "Configuration not found.");
    const credential = config.credentials[config.mode];
    if (!credential) return fail(400, "An API key is required for the selected mode.");

    const key = await secrets.decrypt(credential.key);
    try {
      const result = await createMoneiClients()(key).applePayDomain.register(input);
      if (result?.success === true) return respondJson({ success: true, domainName: input.domainName });
      return fail(502, "MONEI did not confirm the Apple Pay domain registration.");
    } catch (error) {
      const message =
        error instanceof ApiException ? error.message.replaceAll(key, "[redacted]") : "";
      return fail(502, message || "MONEI could not register the Apple Pay domain.");
    }
  };
}
