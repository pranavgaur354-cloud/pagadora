import QRCode from "qrcode";
import { api, ApiError, type Approval } from "../api";
import { h, mount } from "../dom";
import { countdown, inr, SCOPE_TEXT, solanaPayLink, usdc } from "../format";
import { canSignTransaction, connect, signTransaction, solanaWallets } from "../wallet";

const CLUSTER = (import.meta.env.VITE_SOLANA_CLUSTER as string | undefined) ?? "devnet";

function line(label: string, value: string, cls = "") {
  return h("div", { class: `line ${cls}` }, h("span", {}, label), h("span", { class: "leader", "aria-hidden": "true" }), h("span", { class: "num" }, value));
}

const explorerTx = (sig: string) => `https://explorer.solana.com/tx/${sig}${CLUSTER === "mainnet-beta" ? "" : `?cluster=${CLUSTER}`}`;

export function approveView(root: HTMLElement, id: string, signedIn: boolean) {
  let timer: number | undefined, poll: number | undefined;
  let submittedSig: string | null = null; // set once the wallet-signed transaction is sent
  const stop = () => { clearInterval(timer); clearInterval(poll); };
  const startPolling = (everyMs: number) => {
    clearInterval(poll);
    poll = window.setInterval(async () => {
      const fresh = await api.approval(id).catch(() => null);
      if (fresh && fresh.status !== "PENDING") render(fresh);
    }, everyMs);
  };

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
      startPolling(2000);
      body = pendingActions(a, signedIn, () => load(), (sig) => { submittedSig = sig; startPolling(1000); });
    } else if (a.status === "APPROVED") {
      mount(root, confirmedView(a, submittedSig));
      return;
    } else {
      const outcome = {
        REJECTED: ["stamp no", "Rejected", "Nothing was paid. Your agent has been told."],
        EXPIRED: ["stamp no", "Expired", "Nothing was paid. Ask your agent for a new quote if you still want this."],
      }[a.status as "REJECTED" | "EXPIRED"];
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

/** The three things that happen after Approve, shown so a slow network never looks frozen. */
const STEPS = ["Approve in your wallet", "Sending to Solana", "Confirming your payment"] as const;
const SLOW_MS = 20_000;

function progressList(active: number): HTMLElement {
  return h("ol", { class: "progress", "aria-label": "Approval progress" },
    ...STEPS.map((label, i) => h("li", {
      class: i < active ? "done" : i === active ? "active" : "todo",
      ...(i === active ? { "aria-current": "step" } : {}),
    }, h("span", { class: "mark", "aria-hidden": "true" }), h("span", {}, label))));
}

function confirmedView(a: Approval, sig: string | null): Node {
  const s = a.summary;
  return h("main", { class: "page confirmed" },
    h("div", { class: "tick", "aria-hidden": "true" }),
    h("h1", { class: "title" }, "Payment approved"),
    h("p", { class: "lede" }, `You paid ${usdc(s.total_usdc)} USDC (${inr(s.total_inr)}) for a ${inr(s.face_value_inr)} ${s.item}.`),
    h("p", {}, "Your voucher will arrive in this app and by email. Your agent has been told, but it never sees the code."),
    h("div", { class: "actions-block" },
      sig ? h("a", { class: "button secondary", href: explorerTx(sig), target: "_blank", rel: "noopener" }, "View the payment on Solana Explorer") : null,
      h("a", { class: "button", href: "/app/" }, "Back to requests")));
}

function pendingActions(a: Approval, signedIn: boolean, reload: () => void, onSubmitted: (sig: string) => void): Node {
  const status = h("p", { class: "status", role: "status" });
  const link = solanaPayLink(location.origin, a.id);
  const qr = h("canvas", { class: "qr", "aria-label": "QR code: scan with your phone wallet to approve" });
  void QRCode.toCanvas(qr, link, { margin: 1, width: 200, color: { dark: "#1B1F3B", light: "#FFFFFF" } });

  const inWallet = solanaWallets().filter(canSignTransaction);
  const buttons = h("div", { class: "actions-block" });
  const progress = h("div", { class: "progress-block", hidden: true });
  let slow: number | undefined;
  const showStep = (i: number) => {
    progress.replaceChildren(progressList(i),
      h("p", { class: "status", role: "status" }, i === 0 ? "Check your wallet and confirm there." : i === 1 ? "Sending your signed payment…" : "Waiting for Solana to confirm. This usually takes a few seconds."));
  };
  const signHere = inWallet.map((w) => h("button", { class: "approve", onclick: async () => {
    buttons.hidden = true; progress.hidden = false; status.textContent = "";
    showStep(0);
    try {
      const account = await connect(w);
      const { transaction } = await api.payTx(a.id, account.address);
      const signed = await signTransaction(w, account, transaction, CLUSTER);
      showStep(1);
      const { signature } = await api.submit(a.id, signed);
      showStep(2);
      onSubmitted(signature);
      slow = window.setTimeout(() => progress.append(h("p", { class: "muted small" },
        "Still confirming. Your payment is safe: it either completes or nothing is taken. You can leave this screen and check your requests later.")), SLOW_MS);
    } catch (e) {
      clearTimeout(slow);
      progress.hidden = true; buttons.hidden = false;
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

  buttons.append(
    ...(signHere.length ? signHere : [h("a", { class: "button approve", href: link }, "Approve in wallet")]),
    ...(reject ? [reject] : []),
    status,
    h("details", { class: "desktop" }, h("summary", {}, "On a computer? Scan with your phone wallet"), qr));
  return h("section", {}, buttons, progress);
}
