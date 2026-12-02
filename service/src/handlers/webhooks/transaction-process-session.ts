import { z } from "zod";
import { getInstallationId } from "../../db/installations.ts";
import { createMoneiClients } from "../../monei/client.ts";
import { sessionAction, sessionTransaction } from "../../payments/createRequest.ts";
import {
  readPaymentSession,
  respondWithSessionFailure,
  respondWithPendingSession,
  type SessionRepository,
} from "../../payments/session.ts";
import type { SaleorWebhookHandler } from "../../saleor/webhooks.ts";
import { hasSaleorCharge } from "../../status.ts";

const processPayload = z.object({
  transaction: sessionTransaction,
  action: z.object({ actionType: sessionAction }),
});
const unboundPaymentTimeoutMs = 120_000;

export function createTransactionProcessSessionHandler(
  repository: SessionRepository,
): SaleorWebhookHandler<"transactionProcessSession"> {
  return async (_request, { authData, payload, deadline }) => {
    const clients = createMoneiClients(payload, deadline);
    const event = processPayload.safeParse(payload).data;
    if (!event) return respondWithSessionFailure("CHARGE", "Invalid transaction.");
    const { transaction, action } = event;
    const installationId = getInstallationId(authData.saleorApiUrl);
    const record = await repository.transactions.getIntent(installationId, transaction.id);
    if (!record) return respondWithSessionFailure(action.actionType, "Payment attempt not found.");
    if (record.failureMessage) return respondWithSessionFailure(record.actionType, record.failureMessage);
    if (!record.moneiPaymentId) {
      return Date.now() - record.createdAt < unboundPaymentTimeoutMs
        ? respondWithPendingSession(record.actionType)
        : respondWithSessionFailure(record.actionType, "The payment could not be started. Please try again.");
    }
    return readPaymentSession(
      repository,
      { installationId, saleorTransactionId: transaction.id },
      { ...record, moneiPaymentId: record.moneiPaymentId },
      { hasCharge: hasSaleorCharge(transaction) },
      clients,
    );
  };
}
