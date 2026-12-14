/** Errors the agent can act on (spec §5.2). Codes are part of the public MCP contract. */
export type DomainErrorCode =
  | "KYC_REQUIRED" | "LIMIT_EXCEEDED" | "QUOTE_EXPIRED" | "OUT_OF_STOCK" | "NOT_FOUND"
  | "INVALID_INPUT" | "RATE_UNAVAILABLE" | "APPROVAL_CLOSED" | "WALLET_NOT_LINKED";

export class DomainError extends Error {
  constructor(readonly code: DomainErrorCode, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
  }
}
