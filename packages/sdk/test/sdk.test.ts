import type { BorshInstructionCoder } from "@anchor-lang/core";
import { describe, expect, it } from "vitest";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { EscrowClient, PROGRAM_ID, configPda, escrowPda, orderIdFromUuid, orderPda, delegationPdas, DELEGATION_PROGRAM_ID } from "../src/index.js";

const client = new EscrowClient(new Connection("http://127.0.0.1:1"));
const id = orderIdFromUuid("0f8fad5b-d9cb-469f-a165-70867728950e");

describe("ids and PDAs", () => {
  it("maps a UUID to its 16 bytes and rejects junk", () => {
    expect(Buffer.from(id).toString("hex")).toBe("0f8fad5bd9cb469fa16570867728950e");
    expect(() => orderIdFromUuid("nope")).toThrow();
  });

  it("derives PDAs with the same seeds as the program", () => {
    expect(configPda()).toEqual(PublicKey.findProgramAddressSync([Buffer.from("config")], PROGRAM_ID)[0]);
    expect(orderPda(id)).toEqual(PublicKey.findProgramAddressSync([Buffer.from("order"), id], PROGRAM_ID)[0]);
    expect(escrowPda(id)).not.toEqual(orderPda(id));
    const d = delegationPdas(orderPda(id));
    expect(d.delegationRecordPda).toEqual(
      PublicKey.findProgramAddressSync([Buffer.from("delegation"), orderPda(id).toBuffer()], DELEGATION_PROGRAM_ID)[0]);
  });
});

describe("createOrderTx", () => {
  const user = Keypair.generate().publicKey, payer = Keypair.generate().publicKey;
  const quoteSigner = Keypair.generate().publicKey, usdcMint = Keypair.generate().publicKey;

  it("requires payer, user and quote signer signatures and pays from the user's ATA", async () => {
    const tx = await client.createOrderTx({
      orderId: id, user, payer, quoteSigner, usdcMint, amountUsdc: 5_807_797n, quoteHash: new Uint8Array(32).fill(7), quoteExpiryUnix: 1_797_000_060,
    });
    expect(tx.feePayer).toEqual(payer);
    const ix = tx.instructions[0]!;
    expect(ix.programId).toEqual(PROGRAM_ID);
    const signers = ix.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58()).sort();
    expect(signers).toEqual([payer, user, quoteSigner].map((k) => k.toBase58()).sort());
    expect(ix.keys.map((k) => k.pubkey.toBase58())).toContain(getAssociatedTokenAddressSync(usdcMint, user).toBase58());
    const decoded = (client.program.coder.instruction as unknown as BorshInstructionCoder).decode(ix.data) as { name: string; data: { amountUsdc: { toString(): string } } };
    expect(decoded.name).toBe("createOrder");
    expect(decoded.data.amountUsdc.toString()).toBe("5807797");
  });

  it("rejects malformed ids and hashes", async () => {
    const base = { user, payer, quoteSigner, usdcMint, amountUsdc: 1n, quoteExpiryUnix: 1 };
    await expect(client.createOrderTx({ ...base, orderId: new Uint8Array(15), quoteHash: new Uint8Array(32) })).rejects.toThrow();
    await expect(client.createOrderTx({ ...base, orderId: id, quoteHash: new Uint8Array(31) })).rejects.toThrow();
  });
});

describe("ER instructions", () => {
  it("delegate targets the delegation program accounts; undelegate carries the magic accounts", async () => {
    const payer = Keypair.generate().publicKey;
    const d = await client.delegateIx(id, payer);
    expect(d.keys.map((k) => k.pubkey.toBase58())).toContain(DELEGATION_PROGRAM_ID.toBase58());
    const u = await client.undelegateIx(id, payer);
    expect(u.keys.map((k) => k.pubkey.toBase58())).toContain("Magic11111111111111111111111111111111111111");
  });

  it("set_status encodes the enum variant", async () => {
    const ix = await client.setStatusIx(id, Keypair.generate().publicKey, "fulfilled");
    const decoded = (client.program.coder.instruction as unknown as BorshInstructionCoder).decode(ix.data) as { name: string; data: { status: object } };
    expect(decoded).toMatchObject({ name: "setStatus", data: { status: { fulfilled: {} } } });
  });
});
