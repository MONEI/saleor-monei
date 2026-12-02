import { getJwksUrlFromSaleorApiUrl } from "@saleor/app-sdk/auth";
import { SALEOR_API_URL_HEADER } from "@saleor/app-sdk/headers";
import type { SaleorApp } from "@saleor/app-sdk/saleor-app";
import { z } from "zod";
import { getInstallationId, type createInstallations } from "../db/installations.ts";
import type { createLocks } from "../db/locks.ts";
import { Deadline } from "../deadline.ts";
import { log } from "../log.ts";
import { APP_IDENTIFIER } from "../saleor/app.ts";
import type { SaleorClient } from "../saleor/client.ts";
import { readSigningKeys, getSigningKeyFingerprint } from "../saleor/signingKeys.ts";

const registration = z.object({ auth_token: z.string().min(1) });
const appIdentity = z.object({
  data: z.object({ app: z.object({ id: z.string().min(1), identifier: z.unknown() }) }),
});

function respondWithRegistrationError(status: number, code: string, message: string) {
  return Response.json({ success: false, error: { code, message } }, { status });
}

export function createRegisterHandler(
  app: SaleorApp,
  installations: ReturnType<typeof createInstallations>,
  locks: ReturnType<typeof createLocks>,
  saleor: SaleorClient,
) {
  return async (request: Request) => {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const saleorApiUrl = request.headers.get(SALEOR_API_URL_HEADER);
    if (!saleorApiUrl) return new Response("Missing saleor-api-url header", { status: 400 });
    const parsed = registration.safeParse(await request.json().catch(() => undefined));
    if (!parsed.success) return new Response("Invalid auth token.", { status: 400 });
    const { auth_token: token } = parsed.data;
    if (!saleor.getAllowedUrl(saleorApiUrl)) {
      return respondWithRegistrationError(403, "SALEOR_URL_PROHIBITED", "Saleor URL is not allowed.");
    }

    const installationId = getInstallationId(saleorApiUrl);
    let lease: Awaited<ReturnType<typeof locks.take>>;
    try {
      lease = await locks.take(`register#${installationId}`);
      if (!lease) {
        return respondWithRegistrationError(409, "REGISTRATION_IN_PROGRESS", "Registration is in progress.");
      }
      const deadline = new Deadline();
      const identityResponse = await saleor.requestSaleor(
        { saleorApiUrl, token },
        "{ app { id identifier } }",
        undefined,
        deadline,
      ).catch(() => undefined);
      const identity = appIdentity.safeParse(
        identityResponse?.ok ? await identityResponse.json().catch(() => undefined) : undefined,
      );
      if (!identity.success) {
        return respondWithRegistrationError(401, "UNKNOWN_APP_ID", "Could not verify the Saleor app ID.");
      }
      const { id: appId, identifier } = identity.data.data.app;
      if (identifier !== APP_IDENTIFIER) {
        return respondWithRegistrationError(403, "APP_IDENTIFIER_MISMATCH", "This token is for another app.");
      }

      const jwks = await saleor.fetchSaleor(getJwksUrlFromSaleorApiUrl(saleorApiUrl), {
        signal: deadline.createSignal(),
      })
        .then((response) => (response.ok ? response.json() : undefined))
        .then(readSigningKeys)
        .catch(() => undefined);
      if (!jwks) {
        return respondWithRegistrationError(401, "JWKS_NOT_AVAILABLE", "Could not verify Saleor signing keys.");
      }

      const previous = await app.apl.get(saleorApiUrl);
      // Publish the confirmation gate before making replacement signing keys available.
      await installations.register(
        saleorApiUrl,
        appId,
        jwks.fingerprint,
        getSigningKeyFingerprint(previous?.jwks),
      );
      await app.apl.set({ saleorApiUrl, appId, token, jwks: jwks.jwks });
      return Response.json({ success: true });
    } catch (error) {
      log("error", "installation_registration_failed", { installationId }, error);
      return respondWithRegistrationError(500, "APL_SET_FAILED", "Could not save the installation.");
    } finally {
      await lease?.release().catch((error: unknown) => {
        log("warning", "registration_lock_release_failed", { installationId }, error);
      });
    }
  };
}
