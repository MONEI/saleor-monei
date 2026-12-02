import { randomBytes } from "node:crypto";
import { getConnectLineText, type ConnectLine } from "./messages.ts";

export const connectPageTitles = {
  waiting: "Connect with MONEI",
  connected: "MONEI is connected",
  failed: "MONEI could not complete this connection",
  refused: "This Connect link does not work",
};

const logo = `<svg class="logo" role="img" aria-label="MONEI" viewBox="0 0 141 31" xmlns='http://www.w3.org/2000/svg'>
    <path id='monei-logo'
          d='M.8.9h8.6l7 11.3 7-11.3H32v29.3h-8.1V13.3l-7.5 11.5h-.2L8.8 13.4v16.7h-8V.9zm51 22.5c1.1 0 2.1-.2 3.1-.6.9-.4 1.7-1 2.3-1.7.6-.7 1.1-1.5 1.5-2.5.4-.9.5-2 .5-3v-.1c0-1.1-.2-2.1-.5-3-.4-.9-.9-1.8-1.5-2.5-.7-.7-1.5-1.3-2.4-1.7-.9-.4-1.9-.6-3.1-.6-1.1 0-2.1.2-3 .6-.9.4-1.7 1-2.3 1.7-.7.7-1.2 1.5-1.5 2.5-.3.9-.5 2-.5 3v.1c0 1.1.2 2.1.5 3 .4.9.9 1.8 1.5 2.5.7.7 1.4 1.3 2.4 1.7.9.4 1.9.6 3 .6zm-.1 7.3c-2.3 0-4.3-.4-6.3-1.2-1.9-.8-3.6-1.9-5-3.2-1.4-1.4-2.5-3-3.3-4.8-.8-1.8-1.2-3.8-1.2-5.9v-.1c0-2.1.4-4.1 1.2-5.9.8-1.9 1.9-3.5 3.3-4.8 1.4-1.4 3.1-2.5 5-3.3 1.9-.8 4-1.2 6.3-1.2S56 .7 58 1.5c1.9.8 3.6 1.9 5 3.2 1.4 1.4 2.5 3 3.3 4.8.8 1.8 1.2 3.8 1.2 5.9v.1c0 2.1-.4 4.1-1.2 5.9-.8 1.9-1.9 3.5-3.3 4.8-1.4 1.4-3.1 2.5-5 3.3-1.9.8-4 1.2-6.3 1.2zM71.8.9h7.6l12 15.5V.9h8v29.3h-7.1l-12.5-16v16h-8V.9zm32.8 0h23.5v6.9h-15.5v4.4h14v6.4h-14v4.6h15.7v6.9h-23.7V.9zm28 0h8.1v29.3h-8.1V.9z'
          fill='#00c1b1' fill-rule='nonzero'/>
</svg>`;
const checkIcon = '<path d="M20 6 9 17l-5-5"/>';
const problemIcon = '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8v.01"/>';

const styles = `
:root {
    --primary: #65427e;
    --primary-hover: #74558b;
    --primary-foreground: #fafafa;
    --success: #00a96e;
    --success-tint: rgba(0, 169, 110, .1);
    --destructive: #df2225;
    --destructive-tint: rgba(223, 34, 37, .1);
    --foreground: #0a0a0a;
    --muted-foreground: #5e5e5e;
    --background: #f3f3f3;
    --muted: #f5f5f5;
    --line: #e5e5e5;
}
*, *::before, *::after { box-sizing: border-box; }
body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
    background: var(--background);
    color: var(--foreground);
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
}
.card {
    width: 100%;
    max-width: 440px;
    padding: 40px 32px 32px;
    background: #fff;
    border: 1px solid var(--line);
    border-radius: 20px;
    box-shadow: 0 4px 12px rgba(10, 10, 10, .06);
    text-align: center;
}
.logo { display: block; height: 24px; width: auto; margin: 0 auto 32px; }
.status-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 56px;
    height: 56px;
    margin: 0 auto 16px;
    border-radius: 999px;
    background: var(--success-tint);
    color: var(--success);
}
[data-state="failed"] .status-icon, [data-state="refused"] .status-icon {
    background: var(--destructive-tint);
    color: var(--destructive);
}
[data-state="waiting"] .status-icon { background: var(--muted); color: var(--muted-foreground); }
.status-icon g { display: none; }
[data-state="connected"] .icon-connected, [data-state="waiting"] .icon-waiting,
[data-state="failed"] .icon-error, [data-state="refused"] .icon-error { display: inline; }
#status { margin: 0 0 24px; }
.message { margin: 0; }
h1 { margin: 0 0 20px; color: var(--foreground); font-size: 22px; line-height: 1.3; font-weight: 600; }
.lines { margin: 0; padding: 0; list-style: none; text-align: left; }
.lines li {
    display: flex;
    gap: 10px;
    padding: 12px 14px;
    border-radius: 14px;
    background: var(--muted);
}
.lines li + li { margin-top: 8px; }
.lines svg { flex: none; margin-top: 3px; }
.line--ok svg { color: var(--success); }
.line--problem svg { color: var(--muted-foreground); }
.button {
    display: inline-block;
    padding: 12px 24px;
    border-radius: 999px;
    background: var(--primary);
    color: var(--primary-foreground);
    border: 0;
    font: inherit;
    font-weight: 600;
    cursor: pointer;
}
.button:hover, .button:focus-visible { background: var(--primary-hover); }
.button:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; }
.hint { margin: 16px 0 0; color: var(--muted-foreground); font-size: 13px; }
`;

function escapeHtml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function renderConnectPage({
  state,
  message,
  lines = [],
  script,
  status = 200,
}: {
  state: keyof typeof connectPageTitles;
  message?: string;
  lines?: ConnectLine[];
  script?: string;
  status?: number;
}) {
  const nonce = randomBytes(18).toString("base64");
  const title = connectPageTitles[state];
  const items = lines.map((line) => `<li class="line--${line.problem ? "problem" : "ok"}">
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${line.problem ? problemIcon : checkIcon}</svg>
    <span>${escapeHtml(getConnectLineText(line))}</span></li>`);
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${title} · MONEI</title>
  <style nonce="${nonce}">${styles}</style>
</head>
<body>
  <main class="card" data-state="${state}">
    ${logo}
    <div class="status-icon" aria-hidden="true">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <g class="icon-connected">${checkIcon}</g>
        <g class="icon-waiting"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></g>
        <g class="icon-error"><path d="M12 8v5M12 16.5v.01"/><circle cx="12" cy="12" r="9"/></g>
      </svg>
    </div>
    <h1>${title}</h1>
    <div id="status" role="status">${message ? `<p class="message">${escapeHtml(message)}</p>` : ""}${items.length ? `<ul class="lines">${items.join("")}</ul>` : ""}</div>
    <button class="button" type="button" id="close">Close window</button>
    <p class="hint">Return to the Saleor dashboard.</p>
  </main>
  <script nonce="${nonce}">
document.getElementById("close").addEventListener("click", () => window.close());
${script ?? ""}
  </script>
</body>
</html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        "x-content-type-options": "nosniff",
      },
    },
  );
}
