import { z } from "zod";
import type { CustomerService } from "../../customers/service.ts";
import type { SessionRepository } from "../../payments/session.ts";
import type { SaleorWebhookHandler } from "../../saleor/webhooks.ts";
import { customerChannel, getCustomerChannelContext } from "./list-stored-payment-methods.ts";

const deleteRequest = customerChannel.extend({ paymentMethodId: z.string().min(1) });

export function createStoredPaymentMethodDeleteRequestedHandler(
  repository: SessionRepository,
  customers: CustomerService,
): SaleorWebhookHandler<"storedPaymentMethodDeleteRequested"> {
  return async (_request, webhook) => {
    const event = deleteRequest.safeParse(webhook.payload).data;
    const context = event && (await getCustomerChannelContext(repository, webhook, event));
    const outcome = event && context && (await customers.deleteStoredCard(context, event.paymentMethodId));
    return Response.json({ result: outcome === "deleted" ? "SUCCESSFULLY_DELETED" : "FAILED_TO_DELETE" });
  };
}
