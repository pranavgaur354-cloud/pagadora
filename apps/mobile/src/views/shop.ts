import { api, ApiError, type CatalogItem, type Quote } from "../api";
import { voucherCard } from "../card";
import { h, mount } from "../dom";
import { countdown, inr, usdc } from "../format";

const CATEGORIES = [["", "All"], ["shopping", "Shopping"], ["food", "Food"], ["streaming", "Streaming"], ["entertainment", "Movies & events"], ["travel", "Travel"]] as const;

/** Browse: every voucher Pagadora sells, by category. */
export async function shopView(root: HTMLElement, category = "") {
  const items = await api.catalog(category || undefined);
  mount(root, h("main", { class: "page" },
    h("header", { class: "bar" }, h("h1", { class: "title" }, "Shop"), h("a", { class: "link", href: "/app/" }, "Wallet")),
    h("p", { class: "muted" }, "Pick a voucher and an amount. You approve and pay in your wallet, just like an agent's request."),
    h("nav", { class: "cats", "aria-label": "Categories" }, ...CATEGORIES.map(([key, label]) =>
      h("button", { class: `cat${key === category ? " on" : ""}`, "aria-pressed": key === category ? "true" : "false",
        onclick: () => { history.replaceState(null, "", key ? `/app/shop?category=${key}` : "/app/shop"); void shopView(root, key); } }, label))),
    items.length ? h("div", { class: "shop-grid" }, ...items.map(shopItem)) : h("p", { class: "muted" }, "Nothing in this category yet.")));
}

function shopItem(i: CatalogItem) {
  const kind = CATEGORIES.find(([k]) => k === i.category)?.[1] ?? "Gift";
  const card = voucherCard({ merchant: i.brand, sub: i.in_stock ? `${kind} voucher` : "Out of stock", footLabel: "From",
    footValue: inr(Math.min(...i.face_values_inr)), extraClass: i.in_stock ? "" : "faded" });
  return i.in_stock ? h("a", { class: "shop-item", href: `/app/shop/${encodeURIComponent(i.sku)}`, "aria-label": `${i.brand}, from ${inr(Math.min(...i.face_values_inr))}` }, card)
    : h("div", { class: "shop-item", "aria-disabled": "true" }, card);
}

/** One voucher: choose an amount, see the full price, then go to the usual approve screen. */
export async function shopItemView(root: HTMLElement, sku: string) {
  const item = (await api.catalog()).find((i) => i.sku === sku);
  if (!item) {
    return mount(root, h("main", { class: "page" }, h("h1", { class: "title" }, "Voucher not found"),
      h("a", { class: "button secondary", href: "/app/shop" }, "Back to the shop")));
  }
  let timer: number | undefined;
  const quoteBox = h("div", { class: "stack" }, h("p", { class: "muted" }, "Choose an amount to see the full price."));
  const amounts = h("div", { class: "amounts", role: "group", "aria-label": "Amount" }, ...item.face_values_inr.map((v) =>
    h("button", { class: "amount", onclick: (e: Event) => pick(v, e.currentTarget as HTMLButtonElement) }, inr(v))));

  async function pick(value: number, btn: HTMLButtonElement) {
    clearInterval(timer);
    amounts.querySelectorAll(".amount").forEach((b) => { b.classList.toggle("on", b === btn); b.setAttribute("aria-pressed", String(b === btn)); });
    quoteBox.replaceChildren(h("p", { class: "muted" }, "Getting the price…"));
    try {
      showQuote(await api.shopQuote(item!.sku, value), value, btn);
    } catch (e) {
      quoteBox.replaceChildren(errorText(e));
    }
  }

  function showQuote(q: Quote, value: number, btn: HTMLButtonElement) {
    const expires = new Date(q.expires_at).getTime();
    const held = h("span", { class: "num" });
    const key = crypto.randomUUID(); // one purchase per price: retrying the button reuses it
    const buy = h("button", { onclick: async () => {
      buy.setAttribute("disabled", ""); buy.textContent = "Creating your order…";
      try {
        const o = await api.shopOrder(q.quote_id, key);
        clearInterval(timer);
        location.assign(`/app/approve/${o.approval_id}`);
      } catch (e) {
        buy.removeAttribute("disabled"); buy.textContent = "Continue to approve";
        quoteBox.append(errorText(e));
      }
    } }, "Continue to approve");
    const tick = () => {
      const left = expires - Date.now();
      held.textContent = countdown(left);
      if (left <= 0) {
        clearInterval(timer);
        quoteBox.replaceChildren(h("p", { class: "muted" }, "That price has expired. Prices are held for 60 seconds."),
          h("button", { class: "secondary", onclick: () => pick(value, btn) }, "Get a new price"));
      }
    };
    quoteBox.replaceChildren(
      h("section", { class: "panel", "aria-label": "Price breakdown" },
        line("Voucher", inr(q.lines.item_inr)), line("Platform fee", inr(q.lines.fee_inr)), line("GST on fee", inr(q.lines.gst_on_fee_inr)),
        line("TDS (1% tax on crypto spends)", inr(q.lines.tds_inr)), line("Total", inr(q.total_inr), "total")),
      h("div", { class: "pay" }, h("span", { class: "muted" }, "You pay"),
        h("span", {}, h("span", { class: "pay-amount num" }, usdc(q.total_usdc)), h("span", { class: "pay-unit" }, "USDC"))),
      h("p", { class: "muted small" }, "Price held for ", held, ". Nothing is paid until you approve in your wallet."),
      buy);
    tick();
    timer = window.setInterval(tick, 250);
  }

  mount(root, h("main", { class: "page" },
    h("header", { class: "bar" }, h("h1", { class: "title" }, item.brand), h("a", { class: "link", href: "/app/shop" }, "Shop")),
    voucherCard({ merchant: item.brand, sub: item.description, footLabel: "Amounts", footValue: `${inr(Math.min(...item.face_values_inr))} to ${inr(Math.max(...item.face_values_inr))}` }),
    h("h2", {}, "Amount"), amounts, quoteBox));
}

function line(label: string, value: string, cls = "") {
  return h("div", { class: `line ${cls}` }, h("span", {}, label), h("span", { class: "num" }, value));
}

function errorText(e: unknown) {
  const code = e instanceof ApiError ? e.code : "";
  const text = code === "KYC_REQUIRED" ? "Finish KYC before buying. (KYC opens in the next release.)"
    : code === "LIMIT_EXCEEDED" ? "This would go over your spending limit."
    : code === "OUT_OF_STOCK" ? "This voucher is out of stock right now."
    : code === "QUOTE_EXPIRED" ? "That price has expired. Choose the amount again for a new one."
    : (e as Error).message;
  return h("p", { class: "notice", role: "alert" }, text);
}
