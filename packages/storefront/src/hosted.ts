import {
  checkErrors,
  gatewayId,
  initializeGateway,
  initializeTransaction,
  listStoredMethods,
  processTransaction,
  requestStoredMethodDelete,
  type GraphqlClient,
  type PaymentMethod,
  type SessionResponse,
} from "./graphql.ts";

export type StoredPaymentMethod = {
  id: string;
  paymentMethodId: string;
  name: string | null;
  type: string;
  supportedPaymentFlows: string[] | null;
  creditCardInfo: {
    brand: string;
    lastDigits: string;
    expMonth: number | null;
    expYear: number | null;
  } | null;
};

type GatewayResult = {
  data: { methods?: PaymentMethod[]; livemode?: boolean } | null;
  errors: { code: string; message: string | null }[] | null;
};

export async function getMethods(client: GraphqlClient, checkoutId: string) {
  const [gateway, stored] = await Promise.all([
    client<{
      paymentGatewayInitialize:
        | (GatewayResult & { gatewayConfigs: (GatewayResult & { id: string })[] | null })
        | null;
    }>(initializeGateway, { id: checkoutId, gateways: [{ id: gatewayId }] }),
    client<{
      checkout: {
        storedPaymentMethods: (StoredPaymentMethod & { gateway: { id: string } })[] | null;
      } | null;
    }>(listStoredMethods, { id: checkoutId }),
  ]);
  const result = gateway.paymentGatewayInitialize;
  checkErrors(result?.errors);
  const config = result?.gatewayConfigs?.find(({ id }) => id === gatewayId);
  checkErrors(config?.errors);
  return {
    methods: config?.data?.methods ?? [],
    livemode: config?.data?.livemode,
    storedPaymentMethods: (stored.checkout?.storedPaymentMethods ?? [])
      .filter(({ gateway }) => gateway.id === gatewayId)
      .map(({ gateway: _gateway, ...method }) => method),
  };
}

export async function deleteStoredCard(client: GraphqlClient, channel: string, id: string) {
  const { storedPaymentMethodRequestDelete: deletion } = await client<{
    storedPaymentMethodRequestDelete: {
      result: string;
      errors: { code: string; message: string | null }[];
    } | null;
  }>(requestStoredMethodDelete, { id, channel });
  checkErrors(deletion?.errors);
  if (deletion?.result !== "SUCCESSFULLY_DELETED") {
    throw new Error("Saleor could not delete the saved card.");
  }
}

export type StartPaymentOptions = {
  checkoutId: string;
  method: PaymentMethod;
  flow: "hosted" | "onsite";
  returnUrl: string;
  saveCard?: boolean;
  storedPaymentMethodId?: string;
};

export type PaymentResult = {
  transactionId: string;
  result: string;
  paymentId?: string;
  redirectUrl?: string;
  message?: string;
  pending?: true;
};

function readPaymentResult(response: SessionResponse | null): PaymentResult {
  checkErrors(response?.errors);
  const transactionId = response?.transaction?.id;
  const event = response?.transactionEvent;
  if (!transactionId || !event) throw new Error("Saleor did not return a transaction result.");

  const { data } = response;
  return {
    transactionId,
    result: event.type,
    ...(event.message && { message: event.message }),
    ...(data?.paymentId && { paymentId: data.paymentId }),
    ...(data?.redirectUrl && { redirectUrl: data.redirectUrl }),
    ...(data?.pending && { pending: true }),
  };
}

export async function startPayment(
  client: GraphqlClient,
  { checkoutId, ...data }: StartPaymentOptions,
) {
  const answer = await client<{ transactionInitialize: SessionResponse | null }>(
    initializeTransaction,
    { id: checkoutId, gateway: { id: gatewayId, data } },
  );
  const result = readPaymentResult(answer.transactionInitialize);
  return result.pending ? finish(client, result.transactionId) : result;
}

export function payHosted(start: PaymentResult) {
  if (!start.redirectUrl) throw new Error("This payment has no hosted page to open.");
  globalThis.location.assign(start.redirectUrl);
}

const pollIntervalMs = 3_000;
const pollTimeoutMs = 120_000;

export async function finish(client: GraphqlClient, transactionId: string): Promise<PaymentResult> {
  const deadline = Date.now() + pollTimeoutMs;
  for (;;) {
    const answer = await client<{ transactionProcess: SessionResponse | null }>(
      processTransaction,
      { id: transactionId },
    );
    const result = readPaymentResult(answer.transactionProcess);
    if (!result.pending) return result;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return result;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
  }
}
