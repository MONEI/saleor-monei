import {
  AppBridge,
  AppBridgeProvider,
  createAuthenticatedFetch,
  useAppBridge,
} from "@saleor/app-sdk/app-bridge";
import { Box, Button, Checkbox, Input, Text, ThemeProvider } from "@saleor/macaw-ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { SubmitEvent } from "react";
import { createRoot } from "react-dom/client";
import type { Mode } from "../src/db/configs.ts";
import type { ConfigFields } from "../src/handlers/config/input.ts";
import { paymentMethods } from "../src/monei/methods.ts";
import type { PaymentMethod } from "../src/monei/methods.ts";
import { useConnect } from "./connect.ts";
import "./style.css";

export type Config = ConfigFields & {
  configId: string;
  credential?: { type: "connect" | "manual"; accountId: string; keyLast4: string };
  connectAttemptId?: string;
  connectSummary?: string;
};
type ConfigData = {
  canConnect: boolean;
  configs: Config[];
  channels: { id: string; name: string; slug: string }[];
  mappings: { channelId: string; configId: string }[];
  needsConfirmation: boolean;
  discardingConfigs: boolean;
};

const methodNames: Record<PaymentMethod, string> = {
  card: "Card",
  bizum: "Bizum",
  paypal: "PayPal",
  applePay: "Apple Pay",
  googlePay: "Google Pay",
  mbway: "MB WAY",
  multibanco: "Multibanco",
};
const api = new URL("api/config", window.location.href);

function ConfigForm({
  config,
  busy,
  canConnect,
  connecting,
  onSave,
  onConnect,
  onCancel,
}: {
  config?: Config;
  busy: boolean;
  canConnect: boolean;
  connecting: boolean;
  onSave: (values: ConfigFields & { key?: string }) => void;
  onConnect: (values: ConfigFields) => void;
  onCancel: () => void;
}) {
  const [mode, setMode] = useState<Mode>(config?.mode ?? "test");
  const [name, setName] = useState(config?.name ?? "");
  const [prefix, setPrefix] = useState(config?.orderIdPrefix ?? "");

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const values = {
      name,
      mode,
      methods: paymentMethods.filter((method) => form.has(method)),
      orderIdPrefix: prefix,
    };
    if (event.nativeEvent.submitter?.getAttribute("value") === "connect") {
      onConnect(values);
    } else {
      onSave({ ...values, key: String(form.get("key")).trim() || undefined });
    }
  }

  return (
    <form onSubmit={submit} autoComplete="off">
      <fieldset disabled={busy} className="editor">
        <legend>{config ? "Edit configuration" : "Add configuration"}</legend>
        <Input
          label="Configuration name"
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
          maxLength={100}
          required
        />
        <label className="field">
          Mode
          <select value={mode} onChange={(event) => setMode(event.currentTarget.value as Mode)}>
            <option value="test">Test</option>
            <option value="live">Live</option>
          </select>
        </label>
        <div className="field">
          <label htmlFor="monei-key">MONEI API key</label>
          <input
            id="monei-key"
            type="password"
            name="key"
            autoComplete="new-password"
            aria-describedby={config ? "monei-key-hint" : undefined}
          />
          {config && (
            <Text id="monei-key-hint" size={2} color="default2">
              Leave blank to use a key already saved for this mode.
            </Text>
          )}
        </div>
        <Input
          label="Order ID prefix"
          value={prefix}
          onChange={(event) => setPrefix(event.currentTarget.value)}
          maxLength={8}
          pattern="[A-Za-z0-9_\-]{0,8}"
          helperText="Optional. Up to 8 letters, digits, underscores or hyphens."
        />
        <fieldset className="methods">
          <legend>Payment methods</legend>
          {paymentMethods.map((method) => (
            <Checkbox
              key={method}
              name={method}
              defaultChecked={config ? config.methods.includes(method) : method === "card"}
            >
              {methodNames[method]}
            </Checkbox>
          ))}
        </fieldset>
        <div className="actions">
          <Button type="submit">Save configuration</Button>
          {!config && canConnect && (
            <Button type="submit" value="connect" variant="secondary" disabled={connecting}>
              Connect with MONEI
            </Button>
          )}
          <Button type="button" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </fieldset>
    </form>
  );
}

function ApplePayDomainForm({
  config,
  busy,
  onRegister,
  onClose,
}: {
  config: Config;
  busy: boolean;
  onRegister: (domainName: string) => Promise<string>;
  onClose: () => void;
}) {
  const [message, setMessage] = useState<{ text: string; success: boolean }>();

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const domainName = String(form.get("domainName") ?? "").trim();
    setMessage(undefined);
    try {
      const registered = await onRegister(domainName);
      setMessage({ text: `${registered} is registered for Apple Pay.`, success: true });
    } catch (error) {
      setMessage({
        text: error instanceof Error ? error.message : "Could not register the Apple Pay domain.",
        success: false,
      });
    }
  }

  return (
    <form onSubmit={submit}>
      <fieldset disabled={busy} className="editor">
        <legend>Register Apple Pay domain for {config.name}</legend>
        <Input
          name="domainName"
          label="Storefront hostname"
          placeholder="shop.example.com"
          maxLength={254}
          autoCapitalize="none"
          spellCheck={false}
          required
        />
        <p>
          <a
            href="https://assets.monei.com/apple-pay/apple-developer-merchantid-domain-association/"
            target="_blank"
            rel="noreferrer"
          >
            Download the domain association file
          </a>{" "}
          and serve it over HTTPS at{" "}
          <code>/.well-known/apple-developer-merchantid-domain-association</code>.
        </p>
        <div className="actions">
          <Button type="submit">Register domain</Button>
          <Button type="button" variant="secondary" onClick={onClose}>
            Close
          </Button>
        </div>
        {message && <p role={message.success ? "status" : "alert"}>{message.text}</p>}
      </fieldset>
    </form>
  );
}

function DeleteAction({
  label,
  message,
  disabled,
  onDelete,
}: {
  label: string;
  message: string;
  disabled: boolean;
  onDelete: () => void;
}) {
  const [isConfirming, setIsConfirming] = useState(false);

  if (!isConfirming) {
    return (
      <Button variant="tertiary" disabled={disabled} onClick={() => setIsConfirming(true)}>
        {label}
      </Button>
    );
  }
  return (
    <div className="actions">
      <p role="alert">{message}</p>
      <Button
        variant="error"
        disabled={disabled}
        onClick={() => {
          setIsConfirming(false);
          onDelete();
        }}
      >
        Confirm deletion
      </Button>
      <Button variant="tertiary" disabled={disabled} onClick={() => setIsConfirming(false)}>
        Cancel
      </Button>
    </div>
  );
}

function Configuration() {
  const { appBridge, appBridgeState } = useAppBridge();
  const request = useMemo(
    () => appBridge && createAuthenticatedFetch(appBridge, window.fetch.bind(window)),
    [appBridge],
  );
  const isReady = Boolean(appBridgeState?.token);
  const [data, setData] = useState<ConfigData>();
  const [error, setError] = useState("");
  const [isBusy, setIsBusy] = useState(false);
  const [editing, setEditing] = useState<Config | "new">();
  const [applePayConfigId, setApplePayConfigId] = useState<string>();
  const applePayConfig = data?.configs.find(({ configId }) => configId === applePayConfigId);

  const applyConnectedConfig = useCallback((config: Config, { created: isCreated }: { created: boolean }) => {
    setData((current) => {
      if (!current) return current;
      const hasConfig = current.configs.some(({ configId }) => configId === config.configId);
      return {
        ...current,
        configs: hasConfig
          ? current.configs.map((entry) => entry.configId === config.configId ? config : entry)
          : [...current.configs, config],
      };
    });
    if (isCreated) setEditing((current) => current === "new" ? undefined : current);
  }, []);
  const connect = useConnect(appBridge, request, applyConnectedConfig, setError);

  const call = useCallback(
    async (path = "", method = "GET", body?: unknown) => {
      if (!request) throw new Error("Open MONEI in the Saleor dashboard.");
      const url = path ? new URL(path, `${api.href}/`) : api;
      const response = await request(url, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.error ?? "Could not complete the configuration request.");
      }
      return response;
    },
    [request],
  );

  const refresh = useCallback(async () => {
    setData(await (await call()).json());
  }, [call]);

  useEffect(() => {
    if (!isReady) return;
    void refresh().catch((error: Error) => setError(error.message));
  }, [isReady, refresh]);

  async function save(
    path: string,
    method: string,
    body?: unknown,
    { closeForm: shouldCloseForm = false }: { closeForm?: boolean } = {},
  ) {
    setIsBusy(true);
    setError("");
    try {
      await call(path, method, body);
      if (shouldCloseForm) setEditing(undefined);
      await refresh();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save the changes.");
    } finally {
      setIsBusy(false);
    }
  }

  async function registerDomain(configId: string, domainName: string) {
    setIsBusy(true);
    setError("");
    try {
      const response = await call(`${configId}/apple-pay-domain`, "POST", { domainName });
      const result = (await response.json()) as { domainName: string };
      return result.domainName;
    } finally {
      setIsBusy(false);
    }
  }

  return (
    <ThemeProvider defaultTheme={appBridgeState?.theme === "dark" ? "defaultDark" : "defaultLight"}>
      <Box as="main" className="layout" backgroundColor="default1" color="default1">
        <Text as="h1" size={8} fontWeight="bold">
          MONEI configuration
        </Text>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        {connect.pending && (
          <div className="actions">
            <p role="status">Finish connecting in the MONEI window. This page will update automatically.</p>
            <Button variant="tertiary" onClick={connect.dismiss}>Dismiss</Button>
          </div>
        )}
        {connect.resultMessage && <p role="status">{connect.resultMessage}</p>}
        {!data && !error && (
          <p role="status">
            {window.parent === window
              ? "Open MONEI in the Saleor dashboard."
              : "Loading configurations…"}
          </p>
        )}
        {data && (
          <>
            {data.needsConfirmation && (
              <section className="panel">
                <Text as="h2" size={5} fontWeight="bold">
                  Confirm this installation
                </Text>
                <p>Review the existing configurations before accepting payments again.</p>
                <div className="actions">
                  {!data.discardingConfigs && (
                    <Button
                      disabled={isBusy}
                      onClick={() => void save("reinstall", "POST", { action: "keep" })}
                    >
                      Use these configurations
                    </Button>
                  )}
                  <DeleteAction
                    label={
                      data.discardingConfigs ? "Finish deleting configurations" : "Delete them"
                    }
                    message="Delete the existing configurations and clear their channel mappings?"
                    disabled={isBusy}
                    onDelete={() => void save("reinstall", "POST", { action: "delete" })}
                  />
                </div>
              </section>
            )}
            <section className="panel">
              <div className="row">
                <Text as="h2" size={5} fontWeight="bold">
                  Configurations
                </Text>
                {!data.needsConfirmation && !editing && (
                  <Button disabled={isBusy} onClick={() => setEditing("new")}>
                    Add configuration
                  </Button>
                )}
              </div>
              {data.configs.length === 0 && !editing && <p>No configurations yet.</p>}
              {data.configs.map((config) => (
                <div className="row" role="group" aria-label={config.name} key={config.configId}>
                  <div>
                    <Text as="h3" size={4} fontWeight="bold">
                      {config.name}
                    </Text>
                    <p>
                      {config.mode === "test" ? "Test" : "Live"}
                      {config.credential &&
                        ` · ${config.credential.accountId} · ••••${config.credential.keyLast4}`}
                    </p>
                  </div>
                  {!data.needsConfirmation && (
                    <div className="actions">
                      <Button
                        variant="secondary"
                        disabled={isBusy}
                        onClick={() => setEditing(config)}
                      >
                        Edit
                      </Button>
                      {data.canConnect && (
                        <Button
                          variant="secondary"
                          disabled={isBusy || connect.opening || connect.pending}
                          onClick={() => void connect.start({ configId: config.configId })}
                        >
                          {config.credential?.type === "connect" ? "Reconnect with MONEI" : "Connect with MONEI"}
                        </Button>
                      )}
                      {config.credential && (
                        <Button
                          variant="secondary"
                          disabled={isBusy}
                          onClick={() => setApplePayConfigId(config.configId)}
                        >
                          Register Apple Pay domain
                        </Button>
                      )}
                      <DeleteAction
                        label="Delete"
                        message={`Delete ${config.name} and remove its channel mappings?`}
                        disabled={isBusy}
                        onDelete={() => void save(config.configId, "DELETE", undefined, { closeForm: true })}
                      />
                    </div>
                  )}
                </div>
              ))}
              {applePayConfig && !data.needsConfirmation && (
                <ApplePayDomainForm
                  key={applePayConfig.configId}
                  config={applePayConfig}
                  busy={isBusy}
                  onRegister={(domainName) => registerDomain(applePayConfig.configId, domainName)}
                  onClose={() => setApplePayConfigId(undefined)}
                />
              )}
              {editing && !data.needsConfirmation && (
                <ConfigForm
                  key={editing === "new" ? "new" : editing.configId}
                  config={editing === "new" ? undefined : editing}
                  busy={isBusy || connect.opening}
                  canConnect={data.canConnect}
                  connecting={connect.pending}
                  onCancel={() => setEditing(undefined)}
                  onConnect={(config) => void connect.start({ config })}
                  onSave={(body) =>
                    void save(
                      editing === "new" ? "" : editing.configId,
                      editing === "new" ? "POST" : "PATCH",
                      body,
                      { closeForm: true },
                    )
                  }
                />
              )}
            </section>
            <section className="panel">
              <Text as="h2" size={5} fontWeight="bold">
                Channel mappings
              </Text>
              {data.channels.length === 0 && <p>No channels are available.</p>}
              {data.channels.map((channel) => (
                <label className="row" key={channel.id}>
                  {channel.name === channel.slug
                    ? channel.name
                    : `${channel.name} (${channel.slug})`}
                  <select
                    disabled={isBusy || data.needsConfirmation}
                    value={
                      data.mappings.find((mapping) => mapping.channelId === channel.id)?.configId ??
                      ""
                    }
                    onChange={(event) =>
                      void save("channels", "PUT", {
                        channelId: channel.id,
                        configId: event.currentTarget.value || null,
                      })
                    }
                  >
                    <option value="">Unmapped</option>
                    {data.configs.map(({ configId, name }) => (
                      <option key={configId} value={configId}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </section>
          </>
        )}
      </Box>
    </ThemeProvider>
  );
}

const appBridge = new AppBridge({
  autoNotifyReady: window.isSecureContext && window.parent !== window,
});
createRoot(document.getElementById("root")!).render(
  <AppBridgeProvider appBridgeInstance={appBridge}>
    <Configuration />
  </AppBridgeProvider>,
);
