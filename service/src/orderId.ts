import { z } from "zod";
import { paymentMethodRules, type PaymentMethod } from "./monei/methods.ts";

export const orderIdPrefix = z.string().regex(/^[A-Za-z0-9_-]{0,8}$/);

export function readSaleorSourceUuid(sourceId: string): string {
  return readGlobalUuid(sourceId, /^(Checkout|Order)$/);
}

function readGlobalUuid(id: string, type: RegExp): string {
  const decoded = Buffer.from(id, "base64");
  if (decoded.toString("base64") !== id) throw new Error("Invalid Saleor global ID");

  const [nodeType, uuid, extra] = decoded.toString("utf8").split(":");
  if (!type.test(nodeType) || !uuid || extra !== undefined) {
    throw new Error("Invalid Saleor global ID");
  }
  return z.guid().parse(uuid).toLowerCase();
}

export function usesCheckoutOrderId(method: PaymentMethod) {
  return !paymentMethodRules[method].perAttempt;
}

export function createOrderId({
  method,
  sourceId,
  transactionId,
  prefix = "",
}: {
  method: PaymentMethod;
  sourceId: string;
  transactionId: string;
  prefix?: string;
}): string {
  const uuid = usesCheckoutOrderId(method)
    ? readSaleorSourceUuid(sourceId)
    : readGlobalUuid(transactionId, /^TransactionItem$/);
  return orderIdPrefix.parse(prefix) + uuid.replaceAll("-", "");
}
