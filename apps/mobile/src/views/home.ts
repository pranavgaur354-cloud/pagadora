import { api, type Agent, type Approval, type Me, type Order } from "../api";
import { voucherCard } from "../card";
import { h, mount } from "../dom";
import { brandStyle, inr, merchantName, SCOPE_TEXT, shortAddr, usdc } from "../format";

const STATUS_TEXT: Record<string, [string, "done" | "wait" | "bad"]> = {
  PENDING_APPROVAL: ["Waiting for you", "wait"], FUNDED: ["Paid, issuing", "wait"], FULFILLING: ["Issuing", "wait"],
  FULFILLED: ["Delivered", "done"], SETTLED: ["Delivered", "done"], EXPIRED: ["Not approved", "bad"], REFUNDING: ["Refunding", "bad"],
  REFUNDED: ["Refunded", "bad"], FAILED: ["Failed, refunding", "bad"], QUOTED: ["Quoted", "wait"],
};
const PAID = new Set(["FUNDED", "FULFILLING", "FULFILLED", "SETTLED"]);

export async function homeView(root: HTMLElement, me: Me) {
  const [pending, orders, agents] = await Promise.all([api.pending(), api.orders(), api.agents()]);
  const pushBtn = await pushButton();
  const vouchers = orders.filter((o) => PAID.has(o.status)).slice(0, 3);
  mount(root, h("main", { class: "page" },
    h("header", { class: "bar" }, h("h1", { class: "title" }, "Wallet"),
      h("button", { class: "link", onclick: async () => { await api.logout(); location.assign("/app/login"); } }, "Sign out")),
    h("a", { class: "button", href: "/app/shop" }, "Browse vouchers"),
    me.kyc_status !== "VERIFIED" ? h("p", { class: "notice" }, "Finish KYC before your agent can buy anything. (KYC opens in the next release.)") : null,
    ...(pending.length ? pending.map(requestCard)
      : [h("p", { class: "muted" }, "Nothing to approve. When your agent asks to buy something, it shows up here and in your notifications.")]),
    pushBtn,
    vouchers.length ? h("h2", {}, "Your vouchers") : null,
    vouchers.length ? h("div", { class: "card-stack" }, ...vouchers.reverse().map((o, i) => voucherCard({
      merchant: merchantName(o.sku), sub: STATUS_TEXT[o.status]?.[0] ?? o.status, footLabel: "Value", footValue: inr(Number(o.item_inr) / 100), index: i }))) : null,
    h("h2", {}, "Orders"),
    orders.length ? h("ul", { class: "list" }, ...orders.map(orderRow)) : h("p", { class: "muted" }, "No orders yet."),
    h("h2", {}, "Connected agents"),
    agents.length ? h("div", { class: "stack" }, ...agents.map((a) => agentCard(a, root, me)))
      : h("p", { class: "muted" }, "None yet. Connect Claude or another AI agent, then ask it to buy vouchers for you."),
    h("a", { class: "button secondary", href: "/app/connect" }, agents.length ? "Connect another agent" : "Connect an agent"),
    h("p", { class: "muted small" }, `Wallet ${me.wallets.filter(Boolean).map(shortAddr).join(", ")}`)));
}

function requestCard(a: Approval) {
  const s = a.summary;
  return h("a", { class: "request-card", href: `/app/approve/${a.id}` },
    h("p", { class: "who" }, h("span", { class: "badge", "aria-hidden": "true" }, s.agent ? "AI" : "You"), s.agent ? `${s.agent.name} wants to buy` : "You started this in the shop"),
    h("p", { class: "item" }, s.item),
    h("span", { class: "row" }, h("span", { class: "num" }, `${usdc(s.total_usdc)} USDC · ${inr(s.total_inr)}`), h("span", { class: "go" }, "Review")));
}

function orderRow(o: Order) {
  const name = merchantName(o.sku);
  const b = brandStyle(o.sku);
  const [text, kind] = STATUS_TEXT[o.status] ?? [o.status, "wait"];
  return h("li", {},
    h("span", { class: `badge ${b.tone}`, "aria-hidden": "true" }, b.initial),
    h("span", { class: "r-main" }, h("strong", {}, name), h("span", {}, `${inr(Number(o.item_inr) / 100)} · ${new Date(o.created_at).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}`)),
    h("span", { class: "r-end" }, h("span", { class: "num" }, `${usdc((Number(o.total_usdc) / 1e6).toFixed(6))} USDC`), h("span", { class: `state ${kind}` }, text)));
}

function agentCard(a: Agent, root: HTMLElement, me: Me) {
  return h("div", { class: "agent-card" },
    h("div", { class: "row" }, h("strong", {}, a.name),
      h("button", { class: "chip-btn", onclick: async () => {
        if (!confirm(`Disconnect ${a.name}? It will lose access immediately.`)) return;
        await api.disconnect(a.id);
        await homeView(root, me);
      } }, "Disconnect")),
    h("p", {}, `Can: ${a.scopes.map((s) => SCOPE_TEXT[s] ?? s).join("; ")}`));
}

async function pushButton(): Promise<Node | null> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return null;
  const { publicKey } = await api.pushKey();
  if (!publicKey) return null;
  const reg = await navigator.serviceWorker.ready;
  if (await reg.pushManager.getSubscription()) return null;
  const btn = h("button", { class: "secondary", onclick: async () => {
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToBytes(publicKey) });
    await api.subscribePush(sub.toJSON());
    btn.replaceWith(h("p", { class: "muted" }, "Notifications on."));
  } }, "Turn on approval notifications");
  return btn;
}

function urlB64ToBytes(s: string) {
  const b = atob((s + "=".repeat((4 - (s.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
