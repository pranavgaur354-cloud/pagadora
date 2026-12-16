import { api } from "../api";
import { voucherCard } from "../card";
import { h, mount } from "../dom";
import { walletLabel } from "../format";
import { connect, onWalletsChanged, signMessage, solanaWallets, walletBrowseLinks } from "../wallet";

const CONSENT_VERSION = "2026-12";

export function loginView(root: HTMLElement, next: string) {
  const status = h("p", { class: "status", role: "status" });
  const consent = h("input", { type: "checkbox", id: "consent" }) as HTMLInputElement;

  const render = () => {
    const wallets = solanaWallets();
    const choices = wallets.length
      ? h("div", { class: "stack" }, ...wallets.map((w) =>
          h("button", { class: "wallet", onclick: () => signIn(w) },
            h("img", { src: w.icon, alt: "", width: "28", height: "28" }), `Sign in with ${walletLabel(w.name)}`)),
          ...(wallets.some((w) => w.name === "Mobile Wallet Adapter")
            ? walletBrowseLinks(location.href).map((l) => h("a", { class: "button secondary", href: l.href }, `Or open in ${l.name}`)) : []))
      : h("div", { class: "stack" },
          h("p", { class: "muted" }, "No wallet found in this browser. Open Pagadora inside your wallet app:"),
          ...walletBrowseLinks(location.href).map((l) => h("a", { class: "button secondary", href: l.href }, `Open in ${l.name}`)));

    mount(root,
      h("main", { class: "page" },
        h("h1", { class: "title" }, "Your agent shops. You ", h("span", { class: "mark-word" }, "approve"), "."),
        h("p", { class: "lede" }, "Vouchers in INR, paid from your USDC. Your AI agent can only ask. Nothing is paid until you sign it in your own wallet."),
        h("label", { class: "check", for: "consent" }, consent,
          h("span", {}, "I agree to the ", h("a", { href: "/app/privacy" }, "privacy notice"), ". Pagadora stores my wallet address, KYC status and order history.")),
        choices, status,
        h("div", { class: "card-stack fan", "aria-hidden": "true" },
          voucherCard({ merchant: "BookMyShow", sub: "Movie voucher", footLabel: "Value", footValue: "₹1,000", index: 0 }),
          voucherCard({ merchant: "Swiggy", sub: "Food voucher", footLabel: "Value", footValue: "₹250", index: 1 }),
          voucherCard({ merchant: "Amazon Pay", sub: "Gift voucher", footLabel: "Value", footValue: "₹500", index: 2 }))));
  };

  async function signIn(w: Parameters<typeof connect>[0]) {
    try {
      status.textContent = "Waiting for your wallet…";
      const account = await connect(w);
      const { nonce, message } = await api.challenge(account.address);
      const signature = await signMessage(w, account, message);
      await api.signIn({ address: account.address, nonce, signature, ...(consent.checked ? { consentVersion: CONSENT_VERSION } : {}) });
      location.assign(safeNext(next));
    } catch (e) {
      status.textContent = (e as Error).message.includes("privacy")
        ? "Tick the privacy notice to create your account."
        : `Sign-in failed: ${(e as Error).message}`;
    }
  }

  render();
  return onWalletsChanged(render);
}

/** Only same-origin relative paths: never an open redirect. */
export function safeNext(next: string | null | undefined): string {
  return next && next.startsWith("/") && !next.startsWith("//") ? next : "/app/";
}
