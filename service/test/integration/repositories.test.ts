import { expect, it } from "vitest";
import { createConfigs } from "../../src/db/configs.ts";
import { createTransactions } from "../../src/db/transactions.ts";
import { useLocalTable } from "./localTable.ts";

const table = useLocalTable();
const configs = createConfigs(table);
const transactions = createTransactions(table);
const manualConfig = {
  name: "Example config",
  mode: "test",
  credentials: { test: { accountId: "account", key: "encrypted credential fixture" } },
  methods: ["card", "bizum"],
  orderIdPrefix: "",
} as const;

it("adds a mode's credentials when their map is absent and preserves the other mode", async () => {
  await configs.create("store", "switch-mode-config", {
    ...manualConfig,
    methods: [...manualConfig.methods],
  });
  const live = { accountId: "live-account", key: "encrypted live credential fixture" };
  await configs.update("store", "switch-mode-config", { mode: "live", credentials: { live } });

  expect((await configs.get("store", "switch-mode-config"))?.credentials).toEqual({
    test: manualConfig.credentials.test,
    live,
  });
});

it("leaves a second intent unbound when the payment already indexes the first intent", async () => {
  const fields = {
    configId: "config",
    mode: "test",
    accountId: "account",
    actionType: "CHARGE",
    orderId: "order",
    amount: 1999,
  } as const;
  for (const transaction of ["first-transaction", "second-transaction"]) {
    await transactions.createIntent("store", transaction, fields);
  }
  const binding = { configId: "config", moneiPaymentId: "payment-id", sourceUuid: "checkout" };
  await transactions.bindPayment("store", { ...binding, saleorTransactionId: "first-transaction" });

  expect(
    await transactions.bindPayment("store", {
      ...binding,
      saleorTransactionId: "second-transaction",
    }),
  ).toBe("mismatch");
  expect(
    (await transactions.getIntent("store", "second-transaction"))?.moneiPaymentId,
  ).toBeUndefined();
  expect(await transactions.getPayment("store", "payment-id")).toBe("first-transaction");
  expect(await transactions.listCheckoutPayments("store", "checkout")).toEqual(["payment-id"]);
});
