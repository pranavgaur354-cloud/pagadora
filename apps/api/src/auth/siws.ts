import bs58 from "bs58";
import nacl from "tweetnacl";
import { PublicKey } from "@solana/web3.js";
import type { Db } from "../db/pool.js";
import { withTx } from "../db/pool.js";
import { DomainError } from "../errors.js";
import { randomBytes } from "node:crypto";

const NONCE_TTL_MS = 5 * 60_000;

/**
 * Sign-In With Solana: the server writes the exact message (bound to domain, address, nonce
 * and time), the wallet signs it, we verify the ed25519 signature. Signing in links the wallet.
 */
export class SiwsService {
  constructor(private readonly db: Db, private readonly origin: URL, private readonly cluster: string, private readonly now: () => Date) {}

  async challenge(address: string): Promise<{ nonce: string; message: string }> {
    try { new PublicKey(address); } catch { throw new DomainError("INVALID_INPUT", "not a Solana address"); }
    // SIWS (EIP-4361) nonces must be alphanumeric: Phantom refuses base64url ("-", "_").
    const nonce = randomBytes(16).toString("hex");
    const issued = this.now();
    const message = [
      `${this.origin.host} wants you to sign in with your Solana account:`,
      address, "",
      "Sign in to Pagadora. This signature does not move any funds.", "",
      // No Chain ID (optional in SIWS): Phantom refuses one that differs from the wallet's network.
      `URI: ${this.origin.origin}`, "Version: 1",
      `Nonce: ${nonce}`, `Issued At: ${issued.toISOString()}`,
    ].join("\n");
    await this.db.query("INSERT INTO siws_nonces (nonce, address, message, expires_at) VALUES ($1,$2,$3,$4)",
      [nonce, address, message, new Date(issued.getTime() + NONCE_TTL_MS)]);
    return { nonce, message };
  }

  /** Verifies and consumes the nonce; returns the user (created on first sign-in with consent). */
  async verify(a: { address: string; nonce: string; signature: string; consentVersion?: string }): Promise<{ userId: string; created: boolean }> {
    return withTx(this.db, async (tx) => {
      const { rows } = await tx.query<{ message: string; expires_at: Date; used_at: Date | null; address: string }>(
        "SELECT message, expires_at, used_at, address FROM siws_nonces WHERE nonce = $1 FOR UPDATE", [a.nonce]);
      const n = rows[0];
      if (!n || n.used_at || n.address !== a.address || n.expires_at <= this.now()) {
        throw new DomainError("INVALID_INPUT", "sign-in request expired; try again");
      }
      let sig: Uint8Array;
      try { sig = bs58.decode(a.signature); } catch { sig = new Uint8Array(); }
      const ok = sig.length === 64 && nacl.sign.detached.verify(new TextEncoder().encode(n.message), sig, new PublicKey(a.address).toBytes());
      if (!ok) throw new DomainError("INVALID_INPUT", "signature does not match");
      await tx.query("UPDATE siws_nonces SET used_at = $2 WHERE nonce = $1", [a.nonce, this.now()]);

      const w = await tx.query<{ user_id: string }>("SELECT user_id FROM wallets WHERE address = $1", [a.address]);
      if (w.rows[0]) return { userId: w.rows[0].user_id, created: false };
      if (!a.consentVersion) throw new DomainError("INVALID_INPUT", "accept the privacy notice to create an account");
      const u = await tx.query<{ id: string }>(
        "INSERT INTO users (consent_version, consent_at) VALUES ($1, $2) RETURNING id", [a.consentVersion, this.now()]);
      const userId = u.rows[0]!.id;
      // Screening runs at link time from M4; until then the wallet stays PENDING.
      await tx.query("INSERT INTO wallets (user_id, address, kind, siws_signature) VALUES ($1,$2,'eoa',$3)", [userId, a.address, a.signature]);
      await tx.query("INSERT INTO audit_log (actor, action, subject, detail) VALUES ($1,'user.created',$2,$3)",
        [`user:${userId}`, `user:${userId}`, JSON.stringify({ wallet: a.address, consent_version: a.consentVersion })]);
      return { userId, created: true };
    });
  }
}
