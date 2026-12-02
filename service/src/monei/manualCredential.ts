import type { Mode } from "../db/configs.ts";
import { createMoneiClients } from "./client.ts";
import { readCredentialAccount } from "./credentials.ts";

export async function verifyManualKey(key: string, mode: Mode) {
  if (!key.startsWith(`pk_${mode}_`)) {
    throw new Error("The API key prefix does not match the selected mode.");
  }

  let account;
  try {
    account = await readCredentialAccount(createMoneiClients()(key));
  } catch {
    throw new Error("MONEI could not verify the API key.");
  }

  if (account.livemode !== (mode === "live")) {
    throw new Error("The MONEI account mode does not match the selected mode.");
  }
  return account.accountId;
}
