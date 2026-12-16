import { h } from "./dom";
import { brandStyle } from "./format";

/** A merchant's voucher card: colour and illustration come from brandStyle(). */
export function voucherCard(o: { merchant: string; sub: string; footLabel: string; footValue: string; extraClass?: string; index?: number }): HTMLElement {
  const b = brandStyle(o.merchant);
  const card = h("article", { class: `vcard ${b.tone} ${o.extraClass ?? ""}`.trim() },
    b.art ? h("img", { class: "art", src: b.art, alt: "", width: "168", height: "168", loading: "lazy" }) : null,
    h("div", {},
      h("div", { class: "vcard-head" }, h("span", { class: "badge", "aria-hidden": "true" }, b.initial), h("h3", { class: "vcard-name" }, o.merchant)),
      h("p", { class: "vcard-sub" }, o.sub)),
    h("div", { class: "vcard-foot" }, h("small", {}, o.footLabel), h("strong", { class: "num" }, o.footValue)));
  if (o.index !== undefined) card.style.setProperty("--i", String(o.index));
  return card;
}
