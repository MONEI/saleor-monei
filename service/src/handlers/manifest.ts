import { createManifestHandler as createSaleorManifestHandler } from "@saleor/app-sdk/handlers/fetch-api";
import type { AppManifest } from "@saleor/app-sdk/types";
import app from "../../package.json" with { type: "json" };
import { APP_IDENTIFIER } from "../saleor/app.ts";

export function createManifestHandler(publicBaseUrl: string, webhooks: AppManifest["webhooks"]) {
  return createSaleorManifestHandler({
    manifestFactory: () => ({
      id: APP_IDENTIFIER,
      name: "MONEI",
      version: app.version,
      requiredSaleorVersion: ">=3.23 <4",
      permissions: ["HANDLE_PAYMENTS", "MANAGE_USERS"],
      appUrl: `${publicBaseUrl}/`,
      tokenTargetUrl: `${publicBaseUrl}/api/register`,
      webhooks,
    }),
  });
}
