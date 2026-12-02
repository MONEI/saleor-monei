import { Monei } from "@monei-js/node-sdk";
import { type Mode, modes } from "../db/configs.ts";

export type Credentials = Partial<Record<Mode, { key: string; secret?: string }>>;

function verifies(client: Monei, body: string, header: string, secret?: string) {
  try {
    client.verifySignature(body, header, secret);
    return true;
  } catch {
    return false;
  }
}

export function verifyCallbackSignature(
  body: string,
  header: string,
  config: { mode: Mode; credentials: Credentials },
): Mode[] {
  const verified: Mode[] = [];
  for (const mode of [config.mode, ...modes.filter((mode) => mode !== config.mode)]) {
    const credential = config.credentials[mode];
    if (!credential) continue;

    const client = new Monei(credential.key);
    const { secret } = credential;
    if ((secret && verifies(client, body, header, secret)) || verifies(client, body, header)) {
      verified.push(mode);
    }
  }
  return verified;
}
