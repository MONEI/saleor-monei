import { z } from "zod";
import { customerIdentity, type CustomerService } from "../../customers/service.ts";
import { getInstallationId } from "../../db/installations.ts";
import { log } from "../../log.ts";
import { createMoneiClients } from "../../monei/client.ts";
import type { SessionRepository } from "../../payments/session.ts";
import { saleorId } from "../../saleor/id.ts";
import type { SaleorWebhookHandler } from "../../saleor/webhooks.ts";

export const customerChannel = z.object({
  user: customerIdentity,
  channel: z.object({ id: saleorId }),
});

export async function getCustomerChannelContext(
  repository: SessionRepository,
  { authData, deadline, payload }: Parameters<SaleorWebhookHandler<"listStoredPaymentMethods">>[1],
  { user, channel }: z.infer<typeof customerChannel>,
) {
  const installationId = getInstallationId(authData.saleorApiUrl);
  const ids = { installationId, saleorUserId: user.id };
  try {
    const config = await repository.getActiveConfig(installationId, authData.appId, channel.id);
    if (!config?.credential.accountId) return;
    const scope = {
      saleorUserId: user.id,
      accountId: config.credential.accountId,
      mode: config.mode,
    };
    const forKey = createMoneiClients(payload, deadline);
    try {
      const monei = forKey(await repository.decrypt(config.credential.key));
      return { installationId, scope, user, monei };
    } catch (error) {
      log("error", "customer_channel_key_unavailable", { installationId, ...scope }, error);
    }
  } catch (error) {
    log("error", "customer_channel_config_unavailable", ids, error);
  }
}

export function createListStoredPaymentMethodsHandler(
  repository: SessionRepository,
  customers: CustomerService,
): SaleorWebhookHandler<"listStoredPaymentMethods"> {
  return async (_request, webhook) => {
    const event = customerChannel.safeParse(webhook.payload).data;
    const context = event && (await getCustomerChannelContext(repository, webhook, event));
    return Response.json({
      paymentMethods: context ? await customers.listStoredCards(context) : [],
    });
  };
}
