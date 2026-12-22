import { SALEOR_API_URL_HEADER, SALEOR_AUTHORIZATION_BEARER_HEADER } from "@saleor/app-sdk/headers";
import type { SaleorApp } from "@saleor/app-sdk/saleor-app";
import { createLocalJWKSet, jwtVerify } from "jose";
import { createInstallations, getInstallationId } from "../db/installations.ts";
import { matchesInstallation } from "./signingKeys.ts";

export async function getDashboardInstallation(
  request: Request,
  apl: SaleorApp["apl"],
  installations: ReturnType<typeof createInstallations>,
) {
  const token = request.headers.get(SALEOR_AUTHORIZATION_BEARER_HEADER);
  const saleorApiUrl = request.headers.get(SALEOR_API_URL_HEADER);
  if (!token || !saleorApiUrl || Buffer.byteLength(saleorApiUrl) > 2_048) return;

  const auth = await apl.get(saleorApiUrl);
  if (!auth?.jwks) return;

  try {
    const { payload } = await jwtVerify(token, createLocalJWKSet(JSON.parse(auth.jwks)), {
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });
    if (
      payload.app !== auth.appId ||
      !Array.isArray(payload.user_permissions) ||
      !payload.user_permissions.includes("MANAGE_APPS")
    )
      return;
  } catch {
    return;
  }

  const installationId = getInstallationId(auth.saleorApiUrl);
  const installation = await installations.get(installationId);
  if (!installation || !matchesInstallation(auth, installation)) return;

  return { ...auth, installationId, installation };
}
