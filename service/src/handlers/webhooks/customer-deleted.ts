import { customerIdentity, type CustomerService } from "../../customers/service.ts";
import { getInstallationId } from "../../db/installations.ts";
import { log } from "../../log.ts";
import { createMoneiClients } from "../../monei/client.ts";
import type { SaleorWebhookHandler } from "../../saleor/webhooks.ts";

export function createCustomerDeletedHandler(
  customers: CustomerService,
): SaleorWebhookHandler<"customerDeleted"> {
  return async (_request, { authData, deadline, payload }) => {
    const user = customerIdentity.safeParse(payload.user).data;
    if (user) {
      const installationId = getInstallationId(authData.saleorApiUrl);
      try {
        const outcome = await customers.deleteCustomer(
          installationId,
          user,
          createMoneiClients(payload, deadline),
        );
        if (outcome === "retry") return new Response(null, { status: 503 });
      } catch (error) {
        log(
          "error",
          "customer_mappings_unavailable",
          { installationId, saleorUserId: user.id },
          error,
        );
        return new Response(null, { status: 503 });
      }
    }
    return new Response(null, { status: 204 });
  };
}
