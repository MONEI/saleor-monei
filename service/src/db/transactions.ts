import {
  $add,
  $delete,
  Entity,
  GetItemCommand,
  item,
  number,
  PutItemCommand,
  PutTransaction,
  set,
  string,
  UpdateItemCommand,
  UpdateTransaction,
} from "dynamodb-toolbox";
import type { InputValue } from "dynamodb-toolbox";
import { execute } from "dynamodb-toolbox/entity/actions/transactWrite";
import { isTransactionConflict, isWriteConflict } from "./conflicts.ts";
import { modes } from "./configs.ts";
import { getInstallationPartition } from "./installations.ts";
import type { AppTable } from "./table.ts";

const intentFields = item({
  configId: string(),
  mode: string().enum(...modes),
  accountId: string(),
  actionType: string().enum("CHARGE", "AUTHORIZATION"),
  orderId: string(),
  amount: number(),
  sourceUuid: string().optional(),
});

function getTransactionKey(installationId: string, saleorTransactionId: string) {
  return { PK: getInstallationPartition(installationId), SK: `TRANSACTION#${saleorTransactionId}` };
}

function getPaymentKey(installationId: string, moneiPaymentId: string) {
  return { PK: getInstallationPartition(installationId), SK: `PAYMENT#${moneiPaymentId}` };
}

function getCheckoutKey(installationId: string, sourceUuid: string) {
  return { PK: getInstallationPartition(installationId), SK: `CHECKOUT#${sourceUuid}` };
}

export function createTransactions(table: AppTable) {
  const intent = new Entity({
    name: "TransactionIntent",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      ...intentFields.attributes,
      createdAt: number(),
      moneiPaymentId: string().optional(),
      failureMessage: string().optional(),
    }),
  });
  const payment = new Entity({
    name: "Payment",
    table,
    timestamps: false,
    schema: item({ PK: string().key(), SK: string().key(), saleorTransactionId: string() }),
  });
  const checkout = new Entity({
    name: "CheckoutPayments",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      paymentIds: set(string()).optional(),
    }),
  });

  async function getIntent(installationId: string, saleorTransactionId: string) {
    const { Item } = await intent
      .build(GetItemCommand)
      .key(getTransactionKey(installationId, saleorTransactionId))
      .options({ consistent: true })
      .send();
    return Item;
  }

  return {
    getIntent,
    async listCheckoutPayments(installationId: string, sourceUuid: string) {
      const { Item } = await checkout
        .build(GetItemCommand)
        .key(getCheckoutKey(installationId, sourceUuid))
        .options({ consistent: true })
        .send();
      return [...(Item?.paymentIds ?? [])];
    },
    async createIntent(
      installationId: string,
      saleorTransactionId: string,
      fields: InputValue<typeof intentFields>,
    ) {
      try {
        await intent
          .build(PutItemCommand)
          .item({
            ...fields,
            ...getTransactionKey(installationId, saleorTransactionId),
            createdAt: Date.now(),
          })
          .options({ condition: { attr: "PK", exists: false } })
          .send();
        return "created";
      } catch (error) {
        if (isWriteConflict(error)) return "exists";
        throw error;
      }
    },
    async failIntent(installationId: string, saleorTransactionId: string, failureMessage: string) {
      try {
        await intent
          .build(UpdateItemCommand)
          .item({ ...getTransactionKey(installationId, saleorTransactionId), failureMessage })
          .options({
            condition: {
              and: [
                { attr: "configId", exists: true },
                { attr: "moneiPaymentId", exists: false },
              ],
            },
          })
          .send();
        return "recorded";
      } catch (error) {
        if (isWriteConflict(error)) return "unchanged";
        throw error;
      }
    },
    async getPayment(installationId: string, moneiPaymentId: string) {
      const { Item } = await payment
        .build(GetItemCommand)
        .key(getPaymentKey(installationId, moneiPaymentId))
        .options({ consistent: true })
        .send();
      return Item?.saleorTransactionId;
    },
    async bindPayment(
      installationId: string,
      {
        saleorTransactionId,
        configId,
        moneiPaymentId,
        sourceUuid,
      }: {
        saleorTransactionId: string;
        configId: string;
        moneiPaymentId: string;
        sourceUuid?: string;
      },
    ) {
      const bindIntent = intent
        .build(UpdateTransaction)
        .item({ ...getTransactionKey(installationId, saleorTransactionId), moneiPaymentId })
        .options({
          condition: {
            and: [
              { attr: "configId", eq: configId },
              { attr: "moneiPaymentId", exists: false },
              { attr: "failureMessage", exists: false },
            ],
          },
        });
      const indexPayment = payment
        .build(PutTransaction)
        .item({ ...getPaymentKey(installationId, moneiPaymentId), saleorTransactionId })
        .options({ condition: { attr: "PK", exists: false } });

      try {
        if (sourceUuid) {
          const addAttempt = checkout.build(UpdateTransaction).item({
            ...getCheckoutKey(installationId, sourceUuid),
            paymentIds: $add(new Set([moneiPaymentId])),
          });
          await execute(bindIntent, indexPayment, addAttempt);
        } else {
          await execute(bindIntent, indexPayment);
        }
        return "bound";
      } catch (error) {
        if (isTransactionConflict(error) || !isWriteConflict(error)) throw error;
        const existing = await getIntent(installationId, saleorTransactionId);
        return existing?.configId === configId && existing.moneiPaymentId === moneiPaymentId
          ? "bound"
          : "mismatch";
      }
    },
    async removeCheckoutPayments(
      installationId: string,
      sourceUuid: string,
      terminalPaymentIds: readonly string[],
    ) {
      const terminal = new Set(terminalPaymentIds);
      if (terminal.size === 0) return;

      await checkout
        .build(UpdateItemCommand)
        .item({ ...getCheckoutKey(installationId, sourceUuid), paymentIds: $delete(terminal) })
        .send();
    },
  };
}
