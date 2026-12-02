import { DynamoAPL } from "@saleor/app-sdk/APL/dynamodb";
import { SaleorApp } from "@saleor/app-sdk/saleor-app";
import type { AppTable } from "../db/table.ts";

export const APP_IDENTIFIER = "com.monei.saleor";

export function createSaleorApp(table: AppTable) {
  return new SaleorApp({ apl: DynamoAPL.create({ table }) });
}
