/**
 * M2 acceptance on devnet: create, settle (via ER delegation), refund and expire.
 * Run: pnpm --filter @asp/sdk test:devnet  (after deploy + devnet:setup)
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Connection, Keypair, PublicKey, sendAndConfirmTransaction, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccount, getAccount, mintTo } from "@solana/spl-token";
import { EscrowClient, orderIdFromUuid } from "../src/index.js";
import { BASE_RPC, platformKeys, readState, send } from "../scripts/devnet-common.js";

const state = readState();
const base = new Connection(BASE_RPC, "confirmed");
const er = new Connection(state.erRpc, "confirmed");
const client = new EscrowClient(base, er);
const k = platformKeys();
const mint = new PublicKey(state.usdcMint);
const treasury = new PublicKey(state.treasury);
const user = Keypair.generate(); // holds only USDC, no SOL: the platform pays fees
let userAta: PublicKey;
const AMOUNT = 5_807_797n;

async function chainNow(): Promise<number> {
  return (await base.getBlockTime(await base.getSlot("confirmed")))!;
}

async function createOrder(expiryIn = 60): Promise<Uint8Array> {
  const orderId = orderIdFromUuid(randomUUID());
  const tx = await client.createOrderTx({
    orderId, user: user.publicKey, payer: k.admin.publicKey, quoteSigner: k.quoter.publicKey, usdcMint: mint,
    amountUsdc: AMOUNT, quoteHash: new Uint8Array(32).fill(9), quoteExpiryUnix: (await chainNow()) + expiryIn,
  });
  await sendAndConfirmTransaction(base, tx, [k.admin, k.quoter, user], { commitment: "confirmed" });
  return orderId;
}

async function sendEr(ix: Awaited<ReturnType<typeof client.setStatusIx>>, signer: Keypair) {
  const tx = new Transaction().add(ix);
  tx.feePayer = signer.publicKey;
  tx.recentBlockhash = (await er.getLatestBlockhash()).blockhash;
  tx.sign(signer);
  const sig = await er.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  await er.confirmTransaction(sig, "confirmed");
  const status = await er.getSignatureStatus(sig);
  if (status.value?.err) throw new Error(`ER tx failed: ${JSON.stringify(status.value.err)}`);
  return sig;
}

beforeAll(async () => {
  userAta = await createAssociatedTokenAccount(base, k.admin, mint, user.publicKey);
  await mintTo(base, k.admin, mint, userAta, k.mintAuthority, 100_000_000n);
});

describe("devnet: order_escrow", () => {
  it("create -> delegate -> ER fulfil -> undelegate -> settle", async () => {
    const id = await createOrder();
    expect((await client.fetchOrder(id))?.status).toBe("funded");
    const treasuryBefore = (await getAccount(base, treasury)).amount;

    await send(base, [await client.delegateIx(id, k.settle.publicKey, await client.erIdentity())], [k.settle]);
    expect(await client.isDelegated(id)).toBe(true);

    const t0 = Date.now();
    await sendEr(await client.setStatusIx(id, k.settle.publicKey, "fulfilling"), k.settle);
    await sendEr(await client.setStatusIx(id, k.settle.publicKey, "fulfilled"), k.settle);
    console.log(`ER status updates: ${Date.now() - t0} ms for 2 txs`);
    expect((await client.fetchOrder(id, "er"))?.status).toBe("fulfilled");

    await sendEr(await client.undelegateIx(id, k.settle.publicKey), k.settle);
    await client.waitForUndelegation(id);
    expect((await client.fetchOrder(id))?.status).toBe("fulfilled"); // ER state committed to base

    await send(base, [await client.settleIx({ orderId: id, settleAuthority: k.settle.publicKey, usdcMint: mint })], [k.settle]);
    expect((await client.fetchOrder(id))?.status).toBe("settled");
    expect((await getAccount(base, treasury)).amount - treasuryBefore).toBe(AMOUNT);
  });

  it("create -> delegate -> ER failed -> undelegate -> refund", async () => {
    const id = await createOrder();
    const before = (await getAccount(base, userAta)).amount;
    await send(base, [await client.delegateIx(id, k.settle.publicKey, await client.erIdentity())], [k.settle]);
    await sendEr(await client.setStatusIx(id, k.settle.publicKey, "fulfilling"), k.settle);
    await sendEr(await client.setStatusIx(id, k.settle.publicKey, "failed"), k.settle);
    await sendEr(await client.undelegateIx(id, k.settle.publicKey), k.settle);
    await client.waitForUndelegation(id);
    await send(base, [await client.refundIx({ orderId: id, caller: k.settle.publicKey, usdcMint: mint })], [k.settle]);
    expect((await client.fetchOrder(id))?.status).toBe("refunded");
    expect((await getAccount(base, userAta)).amount - before).toBe(AMOUNT);
  });

  it("create -> refund (never delegated)", async () => {
    const id = await createOrder();
    await send(base, [await client.refundIx({ orderId: id, caller: k.settle.publicKey, usdcMint: mint })], [k.settle]);
    expect((await client.fetchOrder(id))?.status).toBe("refunded");
  });

  it("create -> expire (permissionless, after expiry + grace)", async () => {
    const id = await createOrder(5);
    const config = await client.fetchConfig();
    const deadline = (await client.fetchOrder(id))!.quoteExpiry + config!.gracePeriodSecs.toNumber();
    while ((await chainNow()) <= deadline) await new Promise((r) => setTimeout(r, 2_000));
    // Any signer may call it; the funds can only go back to the user.
    await send(base, [await client.refundIx({ orderId: id, caller: k.admin.publicKey, usdcMint: mint, expire: true })], [k.admin]);
    expect((await client.fetchOrder(id))?.status).toBe("expired");
  });
});
