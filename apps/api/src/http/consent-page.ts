import { SCOPES, type Scope } from "../auth/oauth.js";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function consentPage(a: { clientName: string; clientId: string; registration: string; scopes: Scope[]; hidden: Record<string, string> }) {
  const host = /^https?:/.test(a.clientId) ? new URL(a.clientId).host : "registered app";
  const fields = Object.entries(a.hidden).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("");
  const scopes = a.scopes.map((s) => `<li><b>${esc(s)}</b><br><span>${esc(SCOPES[s])}</span></li>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect ${esc(a.clientName)}</title><link rel="stylesheet" href="/app/consent.css"></head>
<body><main class="card">
<p class="eyebrow">Agentic Pay</p>
<h1>Connect <span>${esc(a.clientName)}</span>?</h1>
<p class="muted">Client: ${esc(host)} (${esc(a.registration === "cimd" ? "verified metadata URL" : "self-registered")})</p>
<p>This agent will be able to:</p><ul class="scopes">${scopes}</ul>
<p class="note">It can never approve a payment. Every purchase waits for you to sign it in your wallet.</p>
<form method="post" action="/oauth/authorize">${fields}
<div class="actions"><button name="decision" value="deny" class="secondary">Deny</button>
<button name="decision" value="approve">Connect</button></div></form>
</main></body></html>`;
}

export function errorPage(title: string, detail: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><link rel="stylesheet" href="/app/consent.css"></head>
<body><main class="card"><h1>${esc(title)}</h1><p>${esc(detail)}</p></main></body></html>`;
}
