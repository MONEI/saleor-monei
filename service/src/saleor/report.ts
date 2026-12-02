import { print } from "graphql";
import { z } from "zod";
import type { Deadline } from "../deadline.ts";
import { hasSaleorCharge } from "../status.ts";
import type { SaleorAuth, SaleorClient } from "./client.ts";
import { ReadTransactionChargeDocument, ReportTransactionEventDocument } from "./generated.ts";
import type { ReportTransactionEventMutationVariables } from "./generated.ts";

const query = print(ReportTransactionEventDocument);
const chargeQuery = print(ReadTransactionChargeDocument);

const reportResponse = z.object({
  data: z
    .object({
      transactionEventReport: z
        .object({
          alreadyProcessed: z.boolean().nullish(),
          errors: z.array(z.object({ code: z.string() })),
        })
        .nullish(),
    })
    .nullish(),
  errors: z.array(z.unknown()).optional(),
});

const amount = z.object({ amount: z.number().nonnegative() });
const chargeResponse = z.object({
  data: z.object({
    transaction: z.object({ chargedAmount: amount, refundedAmount: amount }).nullable(),
  }),
  errors: z.array(z.unknown()).optional(),
});

export async function hasRecordedCharge(saleor: SaleorClient, auth: SaleorAuth, id: string, deadline: Deadline) {
  const transaction = await readTransactionCharge(saleor, auth, id, deadline);
  return transaction && hasSaleorCharge(transaction);
}

export async function readTransactionCharge(saleor: SaleorClient, auth: SaleorAuth, id: string, deadline: Deadline) {
  const response = await saleor.requestSaleor(auth, chargeQuery, { id }, deadline);
  if (!response.ok) throw new Error("Saleor transaction charge request failed");

  const result = chargeResponse.safeParse(await response.json());
  if (!result.success || result.data.errors?.length) {
    throw new Error("Invalid Saleor transaction charge response");
  }
  return result.data.data.transaction;
}

export async function reportTransactionEvent(
  saleor: SaleorClient,
  auth: SaleorAuth,
  {
    id,
    type,
    pspReference,
    amount,
    availableActions,
    message,
  }: ReportTransactionEventMutationVariables,
  deadline: Deadline,
): Promise<"done" | "gone"> {
  const response = await saleor.requestSaleor(
    auth,
    query,
    { id, type, pspReference, amount, availableActions, message },
    deadline,
  );
  if (!response.ok) throw new Error("Saleor transaction event request failed");

  const result = reportResponse.safeParse(await response.json());
  if (!result.success || result.data.errors?.length) {
    throw new Error("Invalid Saleor transaction event response");
  }

  const report = result.data.data?.transactionEventReport;
  if (report) {
    if (report.errors.length === 0 && typeof report.alreadyProcessed === "boolean") return "done";
    if (report.errors.length > 0 && report.errors.every(({ code }) => code === "NOT_FOUND")) {
      return "gone";
    }
  }
  throw new Error("Saleor refused to report the transaction event");
}
