import QRCode from "qrcode";
import { api, ApiError, type Approval } from "../api";
import { h, mount } from "../dom";
import { countdown, inr, SCOPE_TEXT, solanaPayLink, usdc } from "../format";
import { canSignTransaction, connect, signTransaction, solanaWallets } from "../wallet";

const CLUSTER = (import.meta.env.VITE_SOLANA_CLUSTER as string | undefined) ?? "devnet";

function line(label: string, value: string, cls = "") {
  return h("div", { class: `line ${cls}` }, h("span", {}, label), h("span", { class: "leader", "aria-hidden": "true" }), h("span", { class: "num" }, value));
}

export function approveView(root: HTMLElement, id: string, signedIn: boolean) {
  let timer: number | undefined, poll: number | undefined;
  const stop = () => { clearInterval(timer); clearInterval(poll); };

  async function load() {
    try {
      render(await api.approval(id));
    } catch (e) {
      mount(root, h("main", { class: "page" }, h("h1", { class: "title" }, "Request not found"),
        h("p", {}, e instanceof ApiError && e.status === 404 ? "This link is wrong or the request was removed." : (e as Error).message)));
    }
  }

  function render(a: Approval) {
    stop();
    const s = a.summary;
    const expires = new Date(a.expires_at).getTime();
    const total = expires - (Date.now() - 1); // bar starts full on first paint
    const bar = h("div", { class: "drain", role: "progressbar", "aria-label": "Time left to approve" });
    const clock = h("span", { class: "num" });
    const tick = () => {
      const left = expires - Date.now();
      clock.textContent = countdown(left);
      bar.style.setProperty("--left", String(Math.max(0, Math.min(1, left / Math.max(total, 1)))));
      if (left <= 0 && a.status === "PENDING") { stop(); void load(); }
    };

    const host = /^https?:/.test(s.agent.client_id) ? new URL(s.agent.client_id).host : "self-registered app";
    const head = h("header", { class: "receipt-head" },
      h("p", { class: "who" }, h("strong", {}, s.agent.name), ` asked to buy`),
      h("h1", { class: "item" }, s.item),
      h("p", { class: "muted small" }, `Agent: ${host}. Can: ${s.agent.scopes.map((x) => SCOPE_TEXT[x] ?? x).join("; ")}.`));

    const lines = h("section", { class: "lines", "aria-label": "Price breakdown" },
      line("Voucher value", inr(s.face_value_inr)),
      line("Platform fee", inr(s.fee_inr)),
      line("GST on fee", inr(s.gst_inr)),
      line("TDS (1% tax on crypto spends)", inr(s.tds_inr)),
      line("Total", inr(s.total_inr), "total"));

    const pay = h("div", { class: "pay" }, h("span", { class: "pay-amount num" }, usdc(s.total_usdc)), h("span", { class: "pay-unit" }, "USDC"));

    let body: Node;
    if (a.status === "PENDING") {
      timer = window.setInterval(tick, 250);
      poll = window.setInterval(async () => {
        const fresh = await api.approval(id).catch(() => null);
        if (fresh && fresh.status !== "PENDING") render(fresh);
      }, 2000);
      body = pendingActions(a, signedIn, () => load());
    } else {
      const outcome = {
        APPROVED: ["stamp ok", "Approved", "Paid from your wallet. Your voucher will arrive in the app and by email."],
        REJECTED: ["stamp no", "Rejected", "Nothing was paid. Your agent has been told."],
        EXPIRED: ["stamp no", "Expired", "Nothing was paid. Ask your agent for a new quote if you still want this."],
      }[a.status as "APPROVED" | "REJECTED" | "EXPIRED"];
      body = h("div", { class: "outcome" }, h("p", { class: outcome[0]! }, outcome[1]!), h("p", {}, outcome[2]!),
        h("a", { class: "button secondary", href: "/app/" }, "Back to requests"));
    }

    mount(root, h("main", { class: "page" },
      h("article", { class: `receipt ${a.status.toLowerCase()}` },
        a.status === "PENDING" ? bar : null,
        head, lines, pay,
        a.status === "PENDING" ? h("p", { class: "expiry" }, "Price held for ", clock) : null),
      body));
    if (a.status === "PENDING") tick();
  }

  void load();
  return stop;
}

function pendingActions(a: Approval, signedIn: boolean, reload: () => void): Node {
  const status = h("p", { class: "status", role: "status" });
  const link = solanaPayLink(location.origin, a.id);
  const qr = h("canvas", { class: "qr", "aria-label": "QR code: scan with your phone wallet to approve" });
  void QRCode.toCanvas(qr, link, { margin: 1, width: 200, color: { dark: "#1B1F3B", light: "#FFFFFF" } });

  const inWallet = solanaWallets().filter(canSignTransaction);
  const signHere = inWallet.map((w) => h("button", { class: "approve", onclick: async () => {
    try {
      status.textContent = "Check your wallet…";
      const account = await connect(w);
      const { transaction } = await api.payTx(a.id, account.address);
      const signed = await signTransaction(w, account, transaction, CLUSTER);
      await api.submit(a.id, signed);
      status.textContent = "Sent. Waiting for the network to confirm…";
    } catch (e) {
      status.textContent = e instanceof ApiError && e.code === "WALLET_NOT_LINKED"
        ? "That wallet isn't linked to your account. Use the wallet you signed in with."
        : `Not approved: ${(e as Error).message}`;
    }
  } }, `Approve with ${w.name}`));

  const reject = signedIn ? h("button", { class: "reject", onclick: async () => {
    try {
      await api.reject(a.id);
      reload();
    } catch (e) {
      status.textContent = (e as Error).message;
    }
  } }, "Reject") : null;

  return h("section", { class: "actions-block" },
    ...(signHere.length ? signHere : [h("a", { class: "button approve", href: link }, "Approve in wallet")]),
    reject,
    status,
    h("details", { class: "desktop" }, h("summary", {}, "On a computer? Scan with your phone wallet"), qr));
}
