import { createHash } from "node:crypto";
import { Connect, ConnectException } from "@monei-js/node-sdk";
import type { SaleorApp } from "@saleor/app-sdk/saleor-app";
import { z } from "zod";
import type { createSecrets } from "../crypto/secrets.ts";
import { modes, type createConfigs, type Mode } from "../db/configs.ts";
import type { createConnectStates } from "../db/connectStates.ts";
import type { createInstallations } from "../db/installations.ts";
import { isWriteConflict } from "../db/conflicts.ts";
import { Deadline } from "../deadline.ts";
import type { Env } from "../env.ts";
import { createMoneiClients } from "../monei/client.ts";
import { readCredentialAccount } from "../monei/credentials.ts";
import { requireDashboardInstallation } from "../handlers/config/dashboard.ts";
import { log } from "../log.ts";
import { getConnectLineText, type ConnectLine } from "./messages.ts";

export const connectState = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const getNonceCookieName = (state: string) => `__Host-monei-connect-${state}`;

const brokerProblems = new Map([
  ["not_approved", "Live keys are available after MONEI approves your account."],
  ["master_disallowed", "The main account does not allow this connection."],
  ["no_test_account", "This MONEI account has no test account."],
  ["ineligible", "This MONEI account is ineligible to connect."],
  ["temporarily_unavailable", "MONEI Connect is temporarily unavailable. Try again later."],
]);
const brokerCodePattern = /^(?!(?:mk|mksec|pk|sk)_)[a-z][a-z_]{0,63}$/;
const genericProblem = "MONEI could not complete the connection. Start Connect again.";

export function hashConnectValue(value: string) {
  return createHash("sha256").update(value).digest("base64url");
}

export function createConnectService(
  env: Env,
  {
    apl,
    configs,
    states,
    installations,
    secrets,
  }: {
    apl: SaleorApp["apl"];
    configs: ReturnType<typeof createConfigs>;
    states: ReturnType<typeof createConnectStates>;
    installations: ReturnType<typeof createInstallations>;
    secrets: ReturnType<typeof createSecrets>;
  },
) {
  const { encrypt } = secrets;
  const redirectUri = new URL(`${env.PUBLIC_BASE_URL}/api/connect/callback`).href;

  async function complete(
    attempt: NonNullable<Awaited<ReturnType<typeof states.consume>>>,
    state: string,
    code: string,
  ) {
    // Reserve time for the DynamoDB write after the SDK's fixed 35-second exchange.
    const deadline = new Deadline(38_000);
    const { installationId, appId, configId, draft, verifier } = attempt;
    const installation = await installations.get(installationId);
    if (
      installation?.appId !== appId ||
      installation.signingKeys !== attempt.signingKeys ||
      installation.needsConfirmation
    ) {
      throw new ConnectFailure("The Saleor installation changed. Start Connect again.", 409);
    }

    const offer = await Connect.exchange(
      code,
      verifier,
      "saleor",
      redirectUri,
      env.MONEI_CONNECT_URL,
    );
    const getClientForKey = createMoneiClients(undefined, deadline);
    const credentials: Partial<Record<Mode, { accountId: string; key: string; secret: string }>> =
      {};
    const results = await Promise.all(
      modes.map(async (mode): Promise<ConnectLine | undefined> => {
        const brokerCode = offer.errors?.[mode];
        if (brokerCode) {
          log("info", "connect_mode_refused", {
            installationId,
            configId,
            mode,
            code: brokerCodePattern.test(brokerCode) ? brokerCode : "generic",
          });
          return { mode, problem: brokerProblems.get(brokerCode) ?? genericProblem };
        }
        const offered = offer[mode];
        if (!offered) return;
        const { apiKey, signingSecret, accountId } = offered;
        if (
          apiKey.length <= 3 ||
          !apiKey.startsWith("mk_") ||
          signingSecret.length <= 6 ||
          !signingSecret.startsWith("mksec_")
        ) {
          return { mode, problem: `MONEI returned invalid credentials for ${mode} mode.` };
        }

        const account = await readCredentialAccount(getClientForKey(apiKey)).catch(() => undefined);
        if (account?.accountId !== accountId || account.livemode !== (mode === "live")) {
          return { mode, problem: `MONEI could not verify the credentials for ${mode} mode.` };
        }
        const [key, secret] = await Promise.all([encrypt(apiKey), encrypt(signingSecret)]);
        credentials[mode] = { accountId: account.accountId, key, secret };
        return { mode };
      }),
    );
    const lines = results.filter((line) => line !== undefined);
    const isConnected = lines.some(({ problem }) => problem === undefined);
    if (!isConnected) return { isConnected, lines };

    const fields = {
      credentials,
      connectAttemptId: hashConnectValue(state),
      connectSummary: lines.map(getConnectLineText).join(" "),
    };
    const check = installations.buildWriteCheck(installationId, attempt);
    if (draft) {
      await configs.create(installationId, configId, { ...draft, ...fields }, check);
    } else {
      await configs.update(installationId, configId, fields, check);
    }
    return { isConnected, lines };
  }

  return {
    env,
    configs,
    states,
    redirectUri,
    requireDashboard: (request: Request) => requireDashboardInstallation(request, apl, installations),
    complete,
  };
}

export type ConnectService = ReturnType<typeof createConnectService>;

class ConnectFailure extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function getCallbackFailure(error: unknown) {
  if (error instanceof ConnectFailure) return error;
  if (error instanceof ConnectException) {
    return new ConnectFailure(
      error.code === "invalid_grant"
        ? "The MONEI authorization code expired or was already used. Start Connect again."
        : "MONEI could not complete the authorization. Start Connect again.",
      502,
    );
  }
  if (isWriteConflict(error)) {
    return new ConnectFailure(
      "The installation or configuration changed. Start Connect again.",
      409,
    );
  }
  return new ConnectFailure("Could not save the MONEI connection. Start Connect again.", 500);
}
