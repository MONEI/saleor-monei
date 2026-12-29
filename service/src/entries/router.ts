import { createConnectBeginHandler } from "../connect/begin.ts";
import { createConnectCallbackHandler } from "../connect/callback.ts";
import { createConnectService } from "../connect/service.ts";
import { createConnectStartHandler } from "../connect/start.ts";
import { createCustomerService } from "../customers/service.ts";
import { createSecrets } from "../crypto/secrets.ts";
import { createChannels } from "../db/channels.ts";
import { createConfigs } from "../db/configs.ts";
import { createConnectStates } from "../db/connectStates.ts";
import { createCustomers } from "../db/customers.ts";
import { createInstallations } from "../db/installations.ts";
import { createLocks } from "../db/locks.ts";
import { createRefundMarkers } from "../db/refundMarkers.ts";
import { createTransactions } from "../db/transactions.ts";
import type { AppTable } from "../db/table.ts";
import { canUseConnect, type Env } from "../env.ts";
import { createMoneiCallbackHandler } from "../handlers/callbacks/monei.ts";
import { createConfigHandler } from "../handlers/config/routes.ts";
import { createManifestHandler } from "../handlers/manifest.ts";
import { createRegisterHandler } from "../handlers/register.ts";
import { createCustomerDeletedHandler } from "../handlers/webhooks/customer-deleted.ts";
import { createListStoredPaymentMethodsHandler } from "../handlers/webhooks/list-stored-payment-methods.ts";
import { createPaymentGatewayInitializeSessionHandler } from "../handlers/webhooks/payment-gateway-initialize-session.ts";
import { createStoredPaymentMethodDeleteRequestedHandler } from "../handlers/webhooks/stored-payment-method-delete-requested.ts";
import { createTransactionCancelationRequestedHandler } from "../handlers/webhooks/transaction-cancelation-requested.ts";
import { createTransactionChargeRequestedHandler } from "../handlers/webhooks/transaction-charge-requested.ts";
import { createTransactionInitializeSessionHandler } from "../handlers/webhooks/transaction-initialize-session.ts";
import { createTransactionProcessSessionHandler } from "../handlers/webhooks/transaction-process-session.ts";
import { createTransactionRefundRequestedHandler } from "../handlers/webhooks/transaction-refund-requested.ts";
import { createSessionRepository } from "../payments/session.ts";
import { createSaleorApp } from "../saleor/app.ts";
import { createSaleorClient } from "../saleor/client.ts";
import { createWebhooks } from "../saleor/webhooks.ts";

export function createHandler(env: Env, table: AppTable) {
  const basePath = new URL(env.PUBLIC_BASE_URL).pathname.replace(/\/$/, "");
  const saleor = createSaleorClient(env);
  const app = createSaleorApp(table);
  const { apl } = app;
  const configs = createConfigs(table);
  const installations = createInstallations(table);
  const transactions = createTransactions(table);
  const channels = createChannels(table, configs);
  const secrets = createSecrets(env);
  const webhooks = createWebhooks(apl, installations);
  const repository = createSessionRepository({
    configs,
    installations,
    transactions,
    channels,
    secrets,
  });
  const locks = createLocks(table);
  const requested = { ...repository, locks };
  const refundMarkers = createRefundMarkers(table);
  const customers = createCustomerService(createCustomers(table), configs, secrets, saleor);
  const {
    paymentGatewayInitializeSession: gateway,
    transactionInitializeSession: initialize,
    transactionProcessSession: process,
    transactionChargeRequested: charge,
    transactionCancelationRequested: cancel,
    transactionRefundRequested: refund,
    listStoredPaymentMethods: listStored,
    storedPaymentMethodDeleteRequested: deleteStored,
    customerDeleted: deleteCustomer,
    accountDeleted: deleteAccount,
  } = webhooks;
  const manifestWebhooks = Object.values(webhooks).map((webhook) =>
    webhook.getWebhookManifest(env.PUBLIC_BASE_URL),
  );
  const handleConfig = createConfigHandler({
    apl,
    configs,
    channels,
    installations,
    secrets,
    saleor,
    canConnect: canUseConnect(env),
  });
  const handleCallback = createMoneiCallbackHandler(configs, installations, repository, { apl, saleor });
  const connect = createConnectService(env, {
    apl,
    configs,
    states: createConnectStates(table),
    installations,
    secrets,
  });
  const configPath = `${basePath}/api/config`;
  const callbackPath = `${basePath}/api/callbacks/monei/`;
  const routes = new Map<string, (request: Request) => Response | Promise<Response>>([
    [`${basePath}/api/manifest`, createManifestHandler(env.PUBLIC_BASE_URL, manifestWebhooks)],
    [`${basePath}/api/register`, createRegisterHandler(app, installations, locks, saleor)],
    [`${basePath}/api/connect/start`, createConnectStartHandler(connect)],
    [`${basePath}/api/connect/begin`, createConnectBeginHandler(connect)],
    [`${basePath}/api/connect/callback`, createConnectCallbackHandler(connect)],
    [
      `${basePath}${gateway.path}`,
      gateway.createHandler(createPaymentGatewayInitializeSessionHandler(repository)),
    ],
    [
      `${basePath}${initialize.path}`,
      initialize.createHandler(createTransactionInitializeSessionHandler(repository, env, customers)),
    ],
    [`${basePath}${process.path}`, process.createHandler(createTransactionProcessSessionHandler(repository))],
    [`${basePath}${charge.path}`, charge.createHandler(createTransactionChargeRequestedHandler(requested, saleor))],
    [`${basePath}${cancel.path}`, cancel.createHandler(createTransactionCancelationRequestedHandler(requested))],
    [
      `${basePath}${refund.path}`,
      refund.createHandler(createTransactionRefundRequestedHandler(requested, saleor, refundMarkers)),
    ],
    [
      `${basePath}${listStored.path}`,
      listStored.createHandler(createListStoredPaymentMethodsHandler(repository, customers)),
    ],
    [
      `${basePath}${deleteStored.path}`,
      deleteStored.createHandler(createStoredPaymentMethodDeleteRequestedHandler(repository, customers)),
    ],
    [`${basePath}${deleteCustomer.path}`, deleteCustomer.createHandler(createCustomerDeletedHandler(customers))],
    [`${basePath}${deleteAccount.path}`, deleteAccount.createHandler(createCustomerDeletedHandler(customers))],
  ]);

  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (path === configPath || path.startsWith(`${configPath}/`)) {
      return handleConfig(request, path.slice(configPath.length));
    }
    if (path.startsWith(callbackPath)) {
      const ids = /^([\w-]{1,128})\/([\w-]{1,128})$/.exec(path.slice(callbackPath.length));
      if (ids) return handleCallback(request, ids[1], ids[2]);
    }
    const handler = routes.get(path);
    return handler ? handler(request) : new Response("Not found", { status: 404 });
  };
}
