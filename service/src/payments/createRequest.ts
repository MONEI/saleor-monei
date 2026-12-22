import type { CreatePaymentRequest } from "@monei-js/node-sdk";
import { z } from "zod";
import { customerIdentity } from "../customers/service.ts";
import { paymentMethodRules, paymentMethods, type PaymentMethod } from "../monei/methods.ts";
import { isTwoDecimalCurrency, toMinorUnits } from "../money.ts";
import { createOrderId, readSaleorSourceUuid } from "../orderId.ts";
import type { Env } from "../env.ts";
import type { TransactionFlowStrategyEnum } from "../saleor/generated.ts";
import { saleorId } from "../saleor/id.ts";

export const transactionData = z.strictObject({
  method: z.enum(paymentMethods),
  flow: z.enum(["hosted", "onsite"]),
  returnUrl: z.string(),
  saveCard: z.boolean().optional(),
  storedPaymentMethodId: z.string().optional(),
  userAgent: z.string().optional(),
});

export const sessionAction = z.enum(["CHARGE", "AUTHORIZATION"]);
export const sessionTransaction = z.object({
  id: saleorId,
  chargedAmount: z.object({ amount: z.number().nonnegative() }),
  refundedAmount: z.object({ amount: z.number().nonnegative() }).optional(),
});

const address = z.object({
  firstName: z.string(),
  lastName: z.string(),
  streetAddress1: z.string(),
  streetAddress2: z.string(),
  city: z.string(),
  countryArea: z.string(),
  postalCode: z.string(),
  country: z.object({ code: z.string() }),
  phone: z.string().nullable(),
});

export const initializePayload = z.object({
  action: z.object({
    actionType: sessionAction,
    amount: z.number(),
    currency: z.string(),
  }),
  transaction: sessionTransaction,
  data: z.unknown(),
  issuingPrincipal: z.object({ __typename: z.string(), id: z.string() }).nullish(),
  customerIpAddress: z.string().nullish(),
  sourceObject: z.object({
    __typename: z.enum(["Checkout", "Order"]),
    id: z.string(),
    channel: z.object({ id: saleorId, slug: z.string() }),
    email: z.string().nullish(),
    user: customerIdentity
      .extend({
        email: z.string(),
        firstName: z.string(),
        lastName: z.string(),
        defaultBillingAddress: z.object({ phone: z.string().nullable() }).nullish(),
      })
      .nullish(),
    billingAddress: address.nullish(),
    shippingAddress: address.nullish(),
  }),
});

export type InitializePayload = z.infer<typeof initializePayload>;
type TransactionData = z.infer<typeof transactionData>;
export function allowsCurrency(method: PaymentMethod, currency: string) {
  return (
    isTwoDecimalCurrency(currency) && (!paymentMethodRules[method].saleOnly || currency === "EUR")
  );
}

export function resolvePaymentAction(action: TransactionFlowStrategyEnum, method: PaymentMethod) {
  return paymentMethodRules[method].saleOnly ? "CHARGE" : action;
}

export function formatFullName(person?: { firstName: string; lastName: string } | null) {
  if (!person) return;
  return [person.firstName, person.lastName].filter(Boolean).join(" ") || undefined;
}

function buildAddressDetails(value: z.infer<typeof address> | null | undefined, email?: string) {
  if (!value) return;
  return {
    name: formatFullName(value),
    email,
    phone: value.phone || undefined,
    address: {
      country: value.country.code,
      city: value.city,
      line1: value.streetAddress1,
      line2: value.streetAddress2 || undefined,
      state: value.countryArea || undefined,
      zip: value.postalCode || undefined,
    },
  };
}

export function createRequest(
  env: Pick<Env, "ALLOW_HTTP" | "PUBLIC_BASE_URL">,
  payload: InitializePayload,
  data: TransactionData,
  {
    installationId,
    configId,
    prefix,
  }: { installationId: string; configId: string; prefix: string },
): CreatePaymentRequest {
  const { method, flow, returnUrl, userAgent } = data;
  const { sourceObject: source, action, transaction, customerIpAddress } = payload;

  if (flow === "onsite" && paymentMethodRules[method].hostedOnly) {
    throw new Error("This payment method requires hosted checkout.");
  }
  const url = URL.parse(returnUrl);
  if (
    !url ||
    (url.protocol !== "https:" && !(env.ALLOW_HTTP && url.protocol === "http:")) ||
    url.username ||
    url.password
  ) {
    throw new Error("An absolute HTTPS return URL is required.");
  }

  const sourceUuid = readSaleorSourceUuid(source.id);
  const name = formatFullName(source.user) ?? formatFullName(source.billingAddress);
  const email = source.email || source.user?.email || undefined;
  const phone = source.billingAddress?.phone || source.shippingAddress?.phone || undefined;
  return {
    amount: toMinorUnits(action.amount, action.currency),
    currency: action.currency,
    orderId: createOrderId({ method, sourceId: source.id, transactionId: transaction.id, prefix }),
    description: `${source.channel.slug} ${source.__typename.toLowerCase()} ${sourceUuid.slice(0, 8)}`,
    transactionType: resolvePaymentAction(action.actionType, method) === "AUTHORIZATION" ? "AUTH" : "SALE",
    allowedPaymentMethods:
      method === "applePay" || method === "googlePay" ? ["applePay", "googlePay"] : [method],
    callbackUrl: `${env.PUBLIC_BASE_URL}/api/callbacks/monei/${installationId}/${configId}`,
    completeUrl: url.href,
    failUrl: url.href,
    cancelUrl: url.href,
    metadata: { saleorTransactionId: transaction.id, installationId, configId },
    customer: name || email || phone ? { email, name, phone } : undefined,
    billingDetails: buildAddressDetails(source.billingAddress, email),
    shippingDetails: buildAddressDetails(source.shippingAddress, email),
    sessionDetails:
      customerIpAddress || userAgent
        ? { ip: customerIpAddress || undefined, userAgent }
        : undefined,
  };
}
