import type { Payment } from "@monei-js/node-sdk";
import { toMajorUnits } from "./money.ts";
import type { TransactionActionEnum, TransactionFlowStrategyEnum } from "./saleor/generated.ts";

type StatusPayment = Pick<
  Payment,
  "id" | "amount" | "currency" | "status" | "statusMessage" | "nextAction"
>;

type StatusContext = {
  context: "session" | "callback";
  actionType: TransactionFlowStrategyEnum;
  hasCharge: boolean;
};

type StatusEvent = {
  result: `${TransactionFlowStrategyEnum}_${"ACTION_REQUIRED" | "SUCCESS" | "FAILURE"}`;
  pspReference: string;
  amount: number;
  availableActions?: TransactionActionEnum[];
  message?: string;
  data?: { paymentId: string; redirectUrl?: string };
};

export function hasSaleorCharge({ chargedAmount, refundedAmount }: {
  chargedAmount: { amount: number };
  refundedAmount?: { amount: number };
}) {
  return chargedAmount.amount > 0 || (refundedAmount?.amount ?? 0) > 0;
}

export function mapPaymentStatus(
  payment: StatusPayment,
  { context, actionType, hasCharge }: StatusContext,
): StatusEvent | undefined {
  const { id, status, statusMessage, nextAction } = payment;
  if (status === "PAID_OUT") return;
  if (context === "callback") {
    if (status === "PENDING" || status === "PENDING_PROCESSING") return;
    if ((status === "REFUNDED" || status === "PARTIALLY_REFUNDED") && hasCharge) return;
  }

  const event = { pspReference: id, amount: toMajorUnits(payment.amount, payment.currency) };
  switch (status) {
    case "PENDING":
    case "PENDING_PROCESSING":
      return {
        ...event,
        result: `${actionType}_ACTION_REQUIRED`,
        data: { paymentId: id, redirectUrl: nextAction?.redirectUrl },
      };
    case "SUCCEEDED":
    case "PARTIALLY_REFUNDED":
      return { ...event, result: "CHARGE_SUCCESS", availableActions: ["REFUND"] };
    case "REFUNDED":
      return hasCharge
        ? { ...event, result: "CHARGE_SUCCESS", availableActions: [] }
        : { ...event, result: "CHARGE_FAILURE", message: "The payment was refunded" };
    case "AUTHORIZED":
      return { ...event, result: "AUTHORIZATION_SUCCESS", availableActions: ["CHARGE", "CANCEL"] };
    case "FAILED":
    case "CANCELED":
    case "EXPIRED":
      return { ...event, result: `${actionType}_FAILURE`, message: statusMessage };
  }
}
