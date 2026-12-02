import { ApiException, type CreatePaymentRequest, type Payment } from "@monei-js/node-sdk";
import type { CustomerContext, CustomerService } from "../../customers/service.ts";
import { getInstallationId } from "../../db/installations.ts";
import { Deadline } from "../../deadline.ts";
import type { Env } from "../../env.ts";
import { createMoneiClients } from "../../monei/client.ts";
import { readMoneiHttpStatus } from "../../monei/errors.ts";
import { log } from "../../log.ts";
import { isCleanRefusal } from "../../payments/requested.ts";
import { readSaleorSourceUuid, usesCheckoutOrderId } from "../../orderId.ts";
import { guardCheckout } from "../../payments/checkoutGuard.ts";
import {
  allowsCurrency,
  createRequest,
  formatFullName,
  initializePayload,
  resolvePaymentAction,
  sessionAction,
  transactionData,
} from "../../payments/createRequest.ts";
import {
  readPaymentSession,
  respondWithSessionFailure,
  respondWithPendingSession,
  respondWithSessionStatus,
  type SessionRepository,
} from "../../payments/session.ts";
import type { SaleorWebhookHandler } from "../../saleor/webhooks.ts";
import { hasSaleorCharge } from "../../status.ts";

const duplicateOrder =
  /^The order "[^"]+" (?:has already been (?:paid|authorized)|is pending processing)$/;

function createFailureMessage(error: unknown) {
  const status = readMoneiHttpStatus(error);
  if (status === undefined || status < 400 || status >= 500 || status === 408) return;
  if (error instanceof ApiException && !isCleanRefusal(error)) return;
  const message = error instanceof ApiException ? error.message : "";
  return duplicateOrder.test(message)
    ? "A payment for this checkout is in progress or already paid."
    : message || "MONEI refused the payment.";
}

export function createTransactionInitializeSessionHandler(
  repository: SessionRepository,
  env: Env,
  customers: CustomerService,
): SaleorWebhookHandler<"transactionInitializeSession"> {
  const { transactions } = repository;
  return async (_request, { authData, payload, deadline }) => {
    const clients = createMoneiClients(payload, deadline);
    const parsed = initializePayload.safeParse(payload);
    if (!parsed.success) {
      const action = sessionAction.safeParse(payload.action?.actionType).data ?? "CHARGE";
      return respondWithSessionFailure(action, "Invalid transaction.");
    }
    const event = parsed.data;
    const { action, transaction, sourceObject } = event;
    const installationId = getInstallationId(authData.saleorApiUrl);
    const ids = { installationId, saleorTransactionId: transaction.id };

    type Intent = NonNullable<Awaited<ReturnType<typeof transactions.getIntent>>>;
    function replaySession(record: Intent) {
      if (record.failureMessage) return respondWithSessionFailure(record.actionType, record.failureMessage);
      if (!record.moneiPaymentId) return respondWithPendingSession(record.actionType);
      return readPaymentSession(
        repository,
        ids,
        { ...record, moneiPaymentId: record.moneiPaymentId },
        { hasCharge: hasSaleorCharge(transaction) },
        clients,
      );
    }

    const existing = await transactions.getIntent(installationId, transaction.id);
    if (existing) return replaySession(existing);

    const config = await repository.getActiveConfig(
      installationId,
      authData.appId,
      sourceObject.channel.id,
    );
    const data = transactionData.safeParse(event.data).data;
    const actionType = data ? resolvePaymentAction(action.actionType, data.method) : action.actionType;
    if (
      !config ||
      !data ||
      !config.methods.includes(data.method) ||
      !allowsCurrency(data.method, action.currency)
    ) {
      return respondWithSessionFailure(actionType, "This payment method is unavailable for the checkout.");
    }

    const { configId, mode, credential, orderIdPrefix } = config;
    let request: CreatePaymentRequest;
    let sourceUuid: string | undefined;
    try {
      request = createRequest(env, event, data, {
        installationId,
        configId,
        prefix: orderIdPrefix,
      });
      if (usesCheckoutOrderId(data.method)) sourceUuid = readSaleorSourceUuid(sourceObject.id);
    } catch (error) {
      return respondWithSessionFailure(
        actionType,
        error instanceof Error && error.name === "Error"
          ? error.message
          : "Invalid payment amount or checkout.",
      );
    }

    const creation = await transactions.createIntent(installationId, transaction.id, {
      configId,
      mode,
      accountId: credential.accountId,
      actionType,
      orderId: request.orderId,
      amount: request.amount,
      sourceUuid,
    });
    if (creation === "exists") {
      const record = await transactions.getIntent(installationId, transaction.id);
      return record ? replaySession(record) : respondWithPendingSession(actionType);
    }

    async function failIntent(message: string) {
      const outcome = await transactions.failIntent(installationId, transaction.id, message);
      return outcome === "recorded"
        ? respondWithSessionFailure(actionType, message)
        : respondWithPendingSession(actionType);
    }

    if (sourceUuid) {
      const message = await guardCheckout(repository, installationId, sourceUuid, clients);
      if (message) return failIntent(message);
    }

    const monei = clients(await repository.decrypt(credential.key));
    const user = sourceObject.user;
    const isOwner =
      user &&
      event.issuingPrincipal?.__typename === "User" &&
      event.issuingPrincipal.id === user.id;
    const requestedStoredCard = data.method === "card" ? data.storedPaymentMethodId : undefined;
    const shouldSaveCard = data.method === "card" && data.saveCard;
    if (!isOwner && (requestedStoredCard !== undefined || shouldSaveCard)) {
      log("warning", "saved_card_options_ignored", ids);
    }

    const context: CustomerContext | undefined = user
      ? {
          installationId,
          scope: { saleorUserId: user.id, accountId: credential.accountId, mode },
          monei,
          user,
        }
      : undefined;
    const remaining = deadline.remainingMs;
    if (context && remaining >= 6_000) {
      const customerDeadline = new Deadline(remaining - 4_000);
      if (isOwner && requestedStoredCard !== undefined) {
        const card = await customers.resolveStoredCard(
          context,
          requestedStoredCard,
          customerDeadline,
        );
        if (!card) return failIntent("This saved card is unavailable.");
        request.customerId = card.moneiCustomerId;
        request.paymentToken = card.token;
      } else {
        const customerId = await customers.getOrCreateCustomerId(
          context,
          {
            email: user?.email,
            name: formatFullName(user),
            phone:
              user?.defaultBillingAddress?.phone || sourceObject.billingAddress?.phone || undefined,
          },
          authData,
          customerDeadline,
        );
        if (customerId) {
          request.customerId = customerId;
          if (isOwner && shouldSaveCard) request.generatePaymentToken = true;
        }
      }
    } else if (isOwner && requestedStoredCard !== undefined) {
      return failIntent("This saved card is unavailable.");
    }

    let payment: Payment;
    try {
      try {
        payment = await monei.payments.create(request);
      } catch (error) {
        const { customerId } = request;
        if (
          !context ||
          !customerId ||
          !(error instanceof ApiException) ||
          error.statusCode !== 404 ||
          error.message !== "Customer not found"
        )
          throw error;

        await customers.forgetCustomerId(context, customerId);
        if (request.paymentToken) return failIntent("This saved card is unavailable. Enter a new card.");
        delete request.customerId;
        delete request.generatePaymentToken;
        payment = await monei.payments.create(request);
      }
    } catch (error) {
      log("warning", "payment_create_failed", { ...ids, configId }, error);
      const message = createFailureMessage(error);
      return message ? failIntent(message) : respondWithPendingSession(actionType);
    }

    try {
      const binding = await transactions.bindPayment(installationId, {
        configId,
        saleorTransactionId: transaction.id,
        moneiPaymentId: payment.id,
        sourceUuid,
      });
      if (binding === "mismatch") throw new Error("Payment binding conflict");
    } catch (error) {
      log(
        "critical",
        "payment_binding_failed",
        { ...ids, configId, paymentId: payment.id },
        error,
      );
      return respondWithPendingSession(actionType);
    }

    return respondWithSessionStatus(payment, actionType, { hasCharge: hasSaleorCharge(transaction) });
  };
}
