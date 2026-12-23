import { z } from "zod";
import { getInstallationId } from "../../db/installations.ts";
import { allowsCurrency } from "../../payments/createRequest.ts";
import type { SessionRepository } from "../../payments/session.ts";
import { saleorId } from "../../saleor/id.ts";
import type { SaleorWebhookHandler } from "../../saleor/webhooks.ts";

const source = z.object({
  channel: z.object({ id: saleorId, currencyCode: z.string() }),
});

export function createPaymentGatewayInitializeSessionHandler(
  repository: SessionRepository,
): SaleorWebhookHandler<"paymentGatewayInitializeSession"> {
  return async (_request, { authData, payload }) => {
    const channel = source.safeParse(payload.sourceObject).data?.channel;
    if (!channel) return Response.json({ data: { methods: [] } });
    const config = await repository.getActiveConfig(
      getInstallationId(authData.saleorApiUrl),
      authData.appId,
      channel.id,
    );
    if (!config) return Response.json({ data: { methods: [] } });

    return Response.json({
      data: {
        methods: config.methods.filter((method) => allowsCurrency(method, channel.currencyCode)),
        livemode: config.mode === "live",
      },
    });
  };
}
