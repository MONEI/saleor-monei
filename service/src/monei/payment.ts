import { PaymentStatus } from "@monei-js/node-sdk";
import { z } from "zod";

export const actionPayment = z.object({
  id: z.string(),
  status: z.enum(PaymentStatus),
  amount: z.int().nonnegative(),
  currency: z.string(),
  statusMessage: z
    .string()
    .nullish()
    .transform((message) => message ?? undefined),
  refundedAmount: z.int().nonnegative().optional(),
});
