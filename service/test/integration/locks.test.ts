import { PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { expect, it } from "vitest";
import { createLocks } from "../../src/db/locks.ts";
import { useLocalTable } from "./localTable.ts";

const table = useLocalTable();
const client = table.getDocumentClient();
const locks = createLocks(table);

it("lets only one concurrent worker act on a payment", async () => {
  const leases = await Promise.all([
    locks.take("concurrent-payment"),
    locks.take("concurrent-payment"),
  ]);
  expect(leases.filter(Boolean)).toHaveLength(1);
});

it("acquires an expired row without waiting for DynamoDB TTL cleanup", async () => {
  await client.send(
    new PutCommand({
      TableName: table.getName(),
      Item: {
        PK: "LOCK#expired-payment",
        SK: "LOCK",
        expiresAt: Math.floor(Date.now() / 1000) - 10,
      },
    }),
  );

  const replacement = await locks.take("expired-payment");
  if (!replacement) throw new Error("Replacement lease was not acquired");
  expect(await locks.take("expired-payment")).toBeUndefined();
  await replacement.release();
  const next = await locks.take("expired-payment");
  if (!next) throw new Error("Lease was not available after release");
  await next.release();
});

it("keeps a successor's lock when an earlier worker releases its expired lease", async () => {
  const paymentId = "reclaimed-payment";
  const original = await locks.take(paymentId);
  if (!original) throw new Error("First lease was not acquired");

  await client.send(
    new UpdateCommand({
      TableName: table.getName(),
      Key: { PK: "LOCK#reclaimed-payment", SK: "LOCK" },
      UpdateExpression: "SET expiresAt = :past",
      ExpressionAttributeValues: { ":past": Math.floor(Date.now() / 1000) - 10 },
    }),
  );
  const successor = await locks.take(paymentId);
  if (!successor) throw new Error("Replacement lease was not acquired");

  await original.release();
  expect(await locks.take(paymentId)).toBeUndefined();
});
