import { CreateTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { Table } from "dynamodb-toolbox";
import type { Env } from "../env.ts";

export function createTable(
  env: Pick<Env, "STAGE" | "AWS_REGION" | "DYNAMODB_ENDPOINT">,
  name = `saleor-monei-${env.STAGE}`,
) {
  const client = new DynamoDBClient({
    region: env.AWS_REGION,
    endpoint: env.DYNAMODB_ENDPOINT,
    ...(env.STAGE === "local" &&
      env.DYNAMODB_ENDPOINT && {
        credentials: { accessKeyId: "local", secretAccessKey: "local" },
      }),
  });

  return new Table({
    name,
    partitionKey: { name: "PK", type: "string" },
    sortKey: { name: "SK", type: "string" },
    documentClient: DynamoDBDocumentClient.from(client, {
      marshallOptions: { removeUndefinedValues: true },
    }),
  });
}

export type AppTable = ReturnType<typeof createTable>;

export async function ensureLocalTable(table: AppTable) {
  const client = table.getDocumentClient();
  try {
    await client.send(
      new CreateTableCommand({
        TableName: table.getName(),
        KeySchema: [
          { AttributeName: "PK", KeyType: "HASH" },
          { AttributeName: "SK", KeyType: "RANGE" },
        ],
        AttributeDefinitions: [
          { AttributeName: "PK", AttributeType: "S" },
          { AttributeName: "SK", AttributeType: "S" },
        ],
        BillingMode: "PAY_PER_REQUEST",
      }),
    );
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "ResourceInUseException") {
      throw error;
    }
  }
}
