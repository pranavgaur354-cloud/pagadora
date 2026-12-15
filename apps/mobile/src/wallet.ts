import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { SolanaSignMessage, SolanaSignTransaction, type SolanaSignMessageFeature, type SolanaSignTransactionFeature } from "@solana/wallet-standard-features";
import bs58 from "bs58";

/** Wallets the browser exposes via Wallet Standard (Phantom, Solflare, Backpack… or their in-app browsers). */
export function solanaWallets(): Wallet[] {
  return getWallets().get().filter((w) => SolanaSignMessage in w.features && "standard:connect" in w.features);
}

export function onWalletsChanged(cb: () => void): () => void {
  const { on } = getWallets();
  const a = on("register", cb), b = on("unregister", cb);
  return () => { a(); b(); };
}

export async function connect(w: Wallet): Promise<WalletAccount> {
  const feature = w.features["standard:connect"] as { connect: () => Promise<{ accounts: readonly WalletAccount[] }> };
  const { accounts } = await feature.connect();
  const acct = accounts.find((a) => a.chains.some((c) => c.startsWith("solana:"))) ?? accounts[0];
  if (!acct) throw new Error("The wallet did not share an account.");
  return acct;
}

export async function signMessage(w: Wallet, account: WalletAccount, message: string): Promise<string> {
  const f = w.features[SolanaSignMessage] as SolanaSignMessageFeature[typeof SolanaSignMessage];
  const [out] = await f.signMessage({ account, message: new TextEncoder().encode(message) });
  if (!out) throw new Error("The wallet returned no signature.");
  return bs58.encode(out.signature);
}

export const canSignTransaction = (w: Wallet) => SolanaSignTransaction in w.features;

export async function signTransaction(w: Wallet, account: WalletAccount, txBase64: string, cluster: string): Promise<string> {
  const f = w.features[SolanaSignTransaction] as SolanaSignTransactionFeature[typeof SolanaSignTransaction];
  const bytes = Uint8Array.from(atob(txBase64), (c) => c.charCodeAt(0));
  const [out] = await f.signTransaction({ account, transaction: bytes, chain: `solana:${cluster}` as `${string}:${string}` });
  if (!out) throw new Error("The wallet returned no transaction.");
  return btoa(String.fromCharCode(...out.signedTransaction));
}

/** Open this page inside a mobile wallet's browser (where Wallet Standard is available). */
export const walletBrowseLinks = (url: string) => [
  { name: "Phantom", href: `https://phantom.app/ul/browse/${encodeURIComponent(url)}?ref=${encodeURIComponent(location.origin)}` },
  { name: "Solflare", href: `https://solflare.com/ul/v1/browse/${encodeURIComponent(url)}?ref=${encodeURIComponent(location.origin)}` },
];
