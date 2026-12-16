import QRCode from "qrcode";
import { api, ApiError, type Approval } from "../api";
import { h, mount } from "../dom";
import { countdown, inr, SCOPE_TEXT, solanaPayLink, usdc, walletLabel } from "../format";
import { voucherCard } from "../card";
import { slideToConfirm } from "../slide";
import { canSignTransaction, connect, signTransaction, solanaWallets } from "../wallet";

const CLUSTER = (import.meta.env.VITE_SOLANA_CLUSTER as string | undefined) ?? "devnet";

function line(label: string, value: string, cls = "") {
  return h("div", { class: `line ${cls}` }, h("span", {}, label), h("span", { class: "num" }, value));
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
    const bar = h("div", { class: "hold", role: "progressbar", "aria-label": "Time left to approve" });
    const clock = h("span", { class: "timer num" });
    const tick = () => {
      const left = expires - Date.now();
      clock.textContent = countdown(left);
      bar.style.setProperty("--left", String(Math.max(0, Math.min(1, left / Math.max(total, 1)))));
      if (left <= 0 && a.status === "PENDING") { stop(); void load(); }
    };

    const ag = s.agent;
    const host = ag && /^https?:/.test(ag.client_id) ? new URL(ag.client_id).host : "self-registered app";
    const head = h("header", { class: "stack" },
      h("h1", { class: "title" }, a.status === "PENDING" ? "Approve" : s.item),
      h("p", { class: "asker" }, h("span", { class: "badge", "aria-hidden": "true" }, ag ? "AI" : "You"),
        ag ? `${ag.name} asked for this` : "You chose this in the shop", a.status === "PENDING" ? clock : null),
      a.status === "PENDING" ? bar : null,
      ag ? h("p", { class: "muted small" }, `Agent: ${host}. Can: ${ag.scopes.map((x) => SCOPE_TEXT[x] ?? x).join("; ")}.`) : null);

    const card = voucherCard({ merchant: s.merchant, sub: s.item, footLabel: "Value", footValue: inr(s.face_value_inr),
      extraClass: a.status === "REJECTED" || a.status === "EXPIRED" ? "faded" : "" });

    const lines = h("section", { class: "panel", "aria-label": "Price breakdown" },
      line("Platform fee", inr(s.fee_inr)),
      line("GST on fee", inr(s.gst_inr)),
      line("TDS (1% tax on crypto spends)", inr(s.tds_inr)),
      line("Total", inr(s.total_inr), "total"));

    const pay = h("div", { class: "pay" }, h("span", { class: "muted" }, "You pay"),
      h("span", {}, h("span", { class: "pay-amount num" }, usdc(s.total_usdc)), h("span", { class: "pay-unit" }, "USDC")));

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
        REJECTED: ["stamp no", "Rejected", ag ? "Nothing was paid. Your agent has been told." : "Nothing was paid."],
        EXPIRED: ["stamp no", "Expired", ag ? "Nothing was paid. Ask your agent for a new quote if you still want this."
          : "Nothing was paid. Get a new price in the shop if you still want this."],
      }[a.status as "REJECTED" | "EXPIRED"];
      body = h("div", { class: "outcome" }, h("p", { class: outcome[0]! }, outcome[1]!), h("p", {}, outcome[2]!),
        h("a", { class: "button secondary", href: "/app/" }, "Back to wallet"));
    }

    mount(root, h("main", { class: "page" }, head, card, lines, pay, body));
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
  return h("main", { class: "page" },
    h("div", { class: "paid-card" },
      voucherCard({ merchant: s.merchant, sub: "Issuing your voucher", footLabel: "Value", footValue: inr(s.face_value_inr) }),
      h("div", { class: "tick", "aria-hidden": "true" })),
    h("h1", { class: "title" }, "Paid. It's in your wallet."),
    h("p", { class: "lede" }, `You paid ${usdc(s.total_usdc)} USDC (${inr(s.total_inr)}) for a ${s.item}. The code arrives here and by email.${s.agent ? " Your agent has been told, but it never sees the code." : ""}`),
    h("div", { class: "progress-block" }, h("ol", { class: "progress", "aria-label": "Payment progress" },
      h("li", { class: "done" }, h("span", { class: "mark", "aria-hidden": "true" }), h("span", {}, "Signed in your wallet")),
      h("li", { class: "done" }, h("span", { class: "mark", "aria-hidden": "true" }), h("span", {}, "Confirmed on Solana")),
      h("li", { class: "active", "aria-current": "step" }, h("span", { class: "mark", "aria-hidden": "true" }), h("span", {}, "Issuing your voucher")))),
    h("div", { class: "stack" },
      h("a", { class: "button", href: "/app/" }, "Back to wallet"),
      sig ? h("a", { class: "button secondary", href: explorerTx(sig), target: "_blank", rel: "noopener" }, "View on Solana Explorer") : null));
}

function pendingActions(a: Approval, signedIn: boolean, reload: () => void, onSubmitted: (sig: string) => void): Node {
  const status = h("p", { class: "status", role: "status" });
  const link = solanaPayLink(location.origin, a.id);
  const qr = h("canvas", { class: "qr", "aria-label": "QR code: scan with your phone wallet to approve" });
  void QRCode.toCanvas(qr, link, { margin: 1, width: 200, color: { dark: "#1E1B16", light: "#FFF4DF" } });

  const inWallet = solanaWallets().filter(canSignTransaction);
  const buttons = h("div", { class: "actions-block" });
  const progress = h("div", { class: "progress-block", hidden: true });
  let slow: number | undefined;
  const showStep = (i: number) => {
    progress.replaceChildren(progressList(i),
      h("p", { class: "status", role: "status" }, i === 0 ? "Check your wallet and confirm there." : i === 1 ? "Sending your signed payment…" : "Waiting for Solana to confirm. This usually takes a few seconds."));
  };
  const approveWith = (w: (typeof inWallet)[number]) => async () => {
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
      for (const sl of sliders) sl.reset();
      status.textContent = e instanceof ApiError && e.code === "WALLET_NOT_LINKED"
        ? "That wallet isn't linked to your account. Use the wallet you signed in with."
        : `Not approved: ${(e as Error).message}`;
    }
  };
  const sliders = inWallet.map((w) => slideToConfirm(inWallet.length > 1 ? `Slide to approve with ${walletLabel(w.name)}` : "Slide to approve in wallet", approveWith(w)));
  const signHere: HTMLElement[] = sliders;

  const reject = signedIn ? h("button", { class: "reject", onclick: async () => {
    try {
      await api.reject(a.id);
      reload();
    } catch (e) {
      status.textContent = (e as Error).message;
    }
  } }, "Reject") : null;

  buttons.append(
    ...(signHere.length ? signHere : [h("a", { class: "button", href: link }, "Approve in wallet")]),
    ...(reject ? [reject] : []),
    status,
    h("details", { class: "desktop" }, h("summary", {}, "On a computer? Scan with your phone wallet"), qr));
  return h("section", {}, buttons, progress);
}
