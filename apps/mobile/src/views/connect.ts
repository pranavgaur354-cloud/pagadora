import { api, type Agent } from "../api";
import { h, mount } from "../dom";
import { claudeCodeCommand } from "../format";

type Tab = "code" | "claude" | "other";
const TABS: [Tab, string][] = [["code", "Claude Code"], ["claude", "Claude app"], ["other", "Other agents"]];

/** How to add Pagadora to an agent, with a live check that the connection went through. */
export async function connectView(root: HTMLElement) {
  const [{ mcp_url: url, server_name: name }, before] = await Promise.all([api.connectInfo(), api.agents()]);
  const known = new Set(before.map((a) => a.id));
  let tab: Tab = "code";
  let poll: number | undefined;

  const steps = h("div", { class: "stack" });
  const tabs = h("div", { class: "cats", role: "tablist", "aria-label": "Your agent" }, ...TABS.map(([key, label]) =>
    h("button", { class: "cat", role: "tab", "data-tab": key, onclick: () => { tab = key; draw(); } }, label)));
  const status = h("p", { class: "waiting", role: "status" }, h("span", { class: "spinner", "aria-hidden": "true" }), "Waiting for your agent to connect…");

  function draw() {
    tabs.querySelectorAll<HTMLButtonElement>(".cat").forEach((b) => {
      const on = b.dataset.tab === tab;
      b.classList.toggle("on", on); b.setAttribute("aria-selected", String(on));
    });
    steps.replaceChildren(...(tab === "code" ? [
      step(1, "In a terminal, add Pagadora:", copyBox(claudeCodeCommand(name, url))),
      step(2, "Start Claude Code and run /mcp. Pick pagadora and choose to sign in."),
      step(3, "This app opens. Check what the agent may do, then approve."),
    ] : tab === "claude" ? [
      step(1, "In Claude, open Connectors (under Customize or Settings), choose Add, then Add custom connector."),
      step(2, "Name it Pagadora and paste this address, then Continue:", copyBox(url)),
      step(3, "Claude opens this app to sign in. Check what it may do, then approve."),
      h("p", { class: "muted small" }, "Works in Claude on the web, desktop and phone. The free plan allows one custom connector."),
    ] : [
      step(1, "Add a remote MCP server (Streamable HTTP) with this address:", copyBox(url)),
      step(2, "Your agent opens this app to sign in with OAuth. Check what it may do, then approve."),
    ]));
  }

  async function check() {
    const now = await api.agents().catch(() => null);
    const fresh = now?.find((a: Agent) => !known.has(a.id));
    if (!fresh) return;
    clearInterval(poll);
    status.className = "connected";
    status.replaceChildren(`${fresh.name} is connected. Ask it to buy a voucher, and the request will show up here.`);
    status.after(h("a", { class: "button", href: "/app/" }, "Back to wallet"));
  }

  draw();
  mount(root, h("main", { class: "page" },
    h("header", { class: "bar" }, h("h1", { class: "title" }, "Connect an agent"), h("a", { class: "link", href: "/app/" }, "Wallet")),
    h("p", { class: "lede" }, "Add Pagadora to your AI agent once. After that, ask it in plain words to buy a voucher."),
    h("section", { class: "panel limits" },
      h("p", {}, h("strong", {}, "It can: "), "search vouchers, see prices, and ask you to buy."),
      h("p", {}, h("strong", {}, "It can't: "), "pay, see your voucher codes, or touch your wallet. Every purchase waits for your slide and signature.")),
    tabs, steps, status));
  poll = window.setInterval(() => void check(), 3000);
  window.addEventListener("pagehide", () => clearInterval(poll), { once: true });
}

function step(n: number, text: string, extra?: Node) {
  return h("div", { class: "step-row" }, h("span", { class: "step-n", "aria-hidden": "true" }, String(n)), h("div", { class: "stack-s" }, h("p", {}, text), extra ?? null));
}

function copyBox(value: string) {
  const code = h("code", {}, value);
  const btn = h("button", { class: "chip-btn copy", onclick: async () => {
    try { await navigator.clipboard.writeText(value); btn.textContent = "Copied"; }
    catch { getSelection()?.selectAllChildren(code); btn.textContent = "Selected, copy it"; }
    setTimeout(() => { btn.textContent = "Copy"; }, 2000);
  } }, "Copy");
  return h("div", { class: "copy-box" }, code, btn);
}
