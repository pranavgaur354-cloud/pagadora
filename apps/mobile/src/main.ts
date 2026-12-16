import "./styles.css";
import { api, ApiError } from "./api";
import { h, mount } from "./dom";
import { approveView } from "./views/approve";
import { connectView } from "./views/connect";
import { homeView } from "./views/home";
import { loginView } from "./views/login";
import { shopItemView, shopView } from "./views/shop";
import { registerMobileWallet } from "./wallet";

const root = document.getElementById("app")!;
registerMobileWallet((import.meta.env.VITE_SOLANA_CLUSTER as string | undefined) ?? "devnet");
if ("serviceWorker" in navigator) void navigator.serviceWorker.register("/app/sw.js", { scope: "/app/" });

async function route() {
  const path = location.pathname.replace(/\/+$/, "") || "/app";
  const params = new URLSearchParams(location.search);
  const me = await api.me().catch((e) => (e instanceof ApiError && e.status === 401 ? null : Promise.reject(e)));

  const approve = path.match(/^\/app\/approve\/([0-9a-f-]{36})$/);
  if (approve) return approveView(root, approve[1]!, !!me); // capability link: works signed out
  if (path === "/app/privacy") return mount(root, h("main", { class: "page" }, h("h1", { class: "title" }, "Privacy notice"),
    h("p", {}, "We keep your wallet address, KYC status (not your documents), orders and approvals, encrypted at rest. You can export or delete your data from the app. Records needed for tax and anti-money-laundering law are kept for five years."),
    h("a", { class: "button secondary", href: "/app/login" }, "Back")));
  if (!me || path === "/app/login") return loginView(root, params.get("next") ?? "/app/");
  if (path === "/app/connect") return connectView(root);
  if (path === "/app/shop") return shopView(root, params.get("category") ?? "");
  const item = path.match(/^\/app\/shop\/([a-z0-9_-]{1,64})$/);
  if (item) return shopItemView(root, item[1]!);
  return homeView(root, me);
}

route().catch((e) => mount(root, h("main", { class: "page" }, h("h1", { class: "title" }, "Something went wrong"), h("p", {}, (e as Error).message),
  h("button", { onclick: () => location.reload() }, "Try again"))));
