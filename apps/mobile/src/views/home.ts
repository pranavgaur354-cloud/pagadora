import { api, type Agent, type Approval, type Me, type Order } from "../api";
import { h, mount } from "../dom";
import { inr, SCOPE_TEXT, shortAddr, usdc } from "../format";

const STATUS_TEXT: Record<string, string> = {
  PENDING_APPROVAL: "Waiting for you", FUNDED: "Paid, issuing voucher", FULFILLING: "Issuing voucher", FULFILLED: "Delivered",
  SETTLED: "Delivered", EXPIRED: "Not approved", REFUNDING: "Refunding", REFUNDED: "Refunded", FAILED: "Failed, refunding", QUOTED: "Quoted",
};

export async function homeView(root: HTMLElement, me: Me) {
  const [pending, orders, agents] = await Promise.all([api.pending(), api.orders(), api.agents()]);
  const pushBtn = await pushButton();
  mount(root, h("main", { class: "page" },
    h("header", { class: "bar" }, h("span", { class: "brand" }, "Agentic Pay"),
      h("button", { class: "link", onclick: async () => { await api.logout(); location.assign("/app/login"); } }, "Sign out")),
    me.kyc_status !== "VERIFIED" ? h("p", { class: "notice" }, "Finish KYC before your agent can buy anything. (KYC opens in the next release.)") : null,
    h("h1", { class: "title" }, pending.length ? `${pending.length} waiting for you` : "Nothing to approve"),
    pending.length ? h("ul", { class: "requests" }, ...pending.map(requestRow))
      : h("p", { class: "muted" }, "When your agent asks to buy something, it shows up here and on your phone's notifications."),
    pushBtn,
    h("h2", {}, "Connected agents"),
    agents.length ? h("ul", { class: "agents" }, ...agents.map((a) => agentRow(a, root, me)))
      : h("p", { class: "muted" }, "None yet. Add Agentic Pay as an MCP server in your agent, then sign in here when it asks."),
    h("h2", {}, "Orders"),
    orders.length ? h("ul", { class: "orders" }, ...orders.map(orderRow)) : h("p", { class: "muted" }, "No orders yet."),
    h("p", { class: "muted small" }, `Wallet ${me.wallets.filter(Boolean).map(shortAddr).join(", ")}`)));
}

function requestRow(a: Approval) {
  const s = a.summary;
  return h("li", {}, h("a", { class: "request", href: `/app/approve/${a.id}` },
    h("span", { class: "r-main" }, h("strong", {}, s.item), h("span", { class: "muted" }, `from ${s.agent.name}`)),
    h("span", { class: "num" }, inr(s.face_value_inr))));
}

function orderRow(o: Order) {
  return h("li", { class: "order" },
    h("span", { class: "r-main" }, h("strong", {}, o.sku), h("span", { class: "muted" }, STATUS_TEXT[o.status] ?? o.status)),
    h("span", { class: "num" }, inr(Number(o.item_inr) / 100), h("small", { class: "muted" }, ` ${usdc((Number(o.total_usdc) / 1e6).toFixed(6))} USDC`)));
}

function agentRow(a: Agent, root: HTMLElement, me: Me) {
  return h("li", { class: "agent" },
    h("span", { class: "r-main" }, h("strong", {}, a.name), h("span", { class: "muted small" }, a.scopes.map((s) => SCOPE_TEXT[s] ?? s).join("; "))),
    h("button", { class: "link danger", onclick: async () => {
      if (!confirm(`Disconnect ${a.name}? It will lose access immediately.`)) return;
      await api.disconnect(a.id);
      await homeView(root, me);
    } }, "Disconnect"));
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
