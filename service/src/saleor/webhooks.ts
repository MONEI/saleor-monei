import type { TypedDocumentNode } from "@graphql-typed-document-node/core";
import type { APL, AuthData } from "@saleor/app-sdk/APL";
import { verifySignatureWithJwks } from "@saleor/app-sdk/auth";
import { SaleorAsyncWebhook, SaleorSyncWebhook } from "@saleor/app-sdk/handlers/fetch-api";
import {
  SALEOR_API_URL_HEADER,
  SALEOR_EVENT_HEADER,
  SALEOR_SIGNATURE_HEADER,
} from "@saleor/app-sdk/headers";
import type { AsyncWebhookEventType, SyncWebhookEventType } from "@saleor/app-sdk/types";
import { z } from "zod";
import { getInstallationId, type createInstallations } from "../db/installations.ts";
import { Deadline } from "../deadline.ts";
import {
  AccountDeletedDocument,
  CustomerDeletedDocument,
  ListStoredPaymentMethodsDocument,
  PaymentGatewayInitializeSessionDocument,
  StoredPaymentMethodDeleteRequestedDocument,
  TransactionCancelationRequestedDocument,
  TransactionChargeRequestedDocument,
  TransactionInitializeSessionDocument,
  TransactionProcessSessionDocument,
  TransactionRefundRequestedDocument,
} from "./generated.ts";
import { matchesInstallation } from "./signingKeys.ts";

const recipient = z.object({ recipient: z.object({ id: z.string() }) });

// Saleor posts the contents of the event field directly. Other Event types have no selection.
type EventPayload<T extends { event: unknown }> = Extract<T["event"], { recipient: unknown }>;
type SubscriptionDocument<T> = TypedDocumentNode<T, Record<string, never>>;
type WebhookHandler<T> = (
  request: Request,
  context: { authData: AuthData; payload: T; deadline: Deadline },
) => Response | Promise<Response>;

export function createWebhooks(apl: APL, installations: ReturnType<typeof createInstallations>) {
  function createWebhook<
    T extends { event: unknown },
    Event extends SyncWebhookEventType | AsyncWebhookEventType,
  >(
    Webhook: new (config: {
      event: Event;
      query: SubscriptionDocument<T>;
      apl: APL;
      webhookPath: string;
    }) => SaleorSyncWebhook<EventPayload<T>> | SaleorAsyncWebhook<EventPayload<T>>,
    event: Event,
    query: SubscriptionDocument<T>,
  ) {
    const hook = new Webhook({
      event,
      query,
      apl,
      webhookPath: `/api/webhooks/${event.toLowerCase().replaceAll("_", "-")}`,
    });
    return {
      path: hook.webhookPath,
      getWebhookManifest: (baseUrl: string) => hook.getWebhookManifest(baseUrl),
      createHandler: (handler: WebhookHandler<EventPayload<T>>) => async (request: Request) => {
        const deadline = new Deadline();
        if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
        const saleorApiUrl = request.headers.get(SALEOR_API_URL_HEADER);
        const signature = request.headers.get(SALEOR_SIGNATURE_HEADER);
        if (
          !signature ||
          !saleorApiUrl ||
          Buffer.byteLength(saleorApiUrl) > 2_048 ||
          request.headers.get(SALEOR_EVENT_HEADER) !== event.toLowerCase()
        ) {
          return new Response("Invalid Saleor webhook headers", { status: 400 });
        }

        const body = await request.text();
        let payload: EventPayload<T>;
        try {
          payload = JSON.parse(body);
        } catch {
          return new Response("Invalid Saleor webhook body", { status: 400 });
        }
        const authData = await apl.get(saleorApiUrl);
        if (!authData?.jwks) return new Response("Saleor app is not registered", { status: 401 });
        // The SDK handler refreshes and persists keys after a failed signature check.
        try {
          await verifySignatureWithJwks(authData.jwks, signature, body);
        } catch {
          return new Response("Invalid Saleor webhook signature", { status: 401 });
        }
        const installation = await installations.get(getInstallationId(saleorApiUrl));
        if (!installation || !matchesInstallation(authData, installation)) {
          return new Response("Saleor registration changed", { status: 401 });
        }
        const parsed = recipient.safeParse(payload);
        if (!parsed.success || parsed.data.recipient.id !== authData.appId) {
          return new Response("Webhook recipient does not match the installation", { status: 403 });
        }
        return handler(request, { authData, payload, deadline });
      },
    };
  }

  return {
    paymentGatewayInitializeSession: createWebhook(
      SaleorSyncWebhook,
      "PAYMENT_GATEWAY_INITIALIZE_SESSION",
      PaymentGatewayInitializeSessionDocument,
    ),
    transactionInitializeSession: createWebhook(
      SaleorSyncWebhook,
      "TRANSACTION_INITIALIZE_SESSION",
      TransactionInitializeSessionDocument,
    ),
    transactionProcessSession: createWebhook(
      SaleorSyncWebhook,
      "TRANSACTION_PROCESS_SESSION",
      TransactionProcessSessionDocument,
    ),
    transactionChargeRequested: createWebhook(
      SaleorSyncWebhook,
      "TRANSACTION_CHARGE_REQUESTED",
      TransactionChargeRequestedDocument,
    ),
    transactionCancelationRequested: createWebhook(
      SaleorSyncWebhook,
      "TRANSACTION_CANCELATION_REQUESTED",
      TransactionCancelationRequestedDocument,
    ),
    transactionRefundRequested: createWebhook(
      SaleorSyncWebhook,
      "TRANSACTION_REFUND_REQUESTED",
      TransactionRefundRequestedDocument,
    ),
    listStoredPaymentMethods: createWebhook(
      SaleorSyncWebhook,
      "LIST_STORED_PAYMENT_METHODS",
      ListStoredPaymentMethodsDocument,
    ),
    storedPaymentMethodDeleteRequested: createWebhook(
      SaleorSyncWebhook,
      "STORED_PAYMENT_METHOD_DELETE_REQUESTED",
      StoredPaymentMethodDeleteRequestedDocument,
    ),
    customerDeleted: createWebhook(SaleorAsyncWebhook, "CUSTOMER_DELETED", CustomerDeletedDocument),
    accountDeleted: createWebhook(SaleorAsyncWebhook, "ACCOUNT_DELETED", AccountDeletedDocument),
  };
}

export type SaleorWebhookHandler<Event extends keyof ReturnType<typeof createWebhooks>> =
  Parameters<ReturnType<typeof createWebhooks>[Event]["createHandler"]>[0];
