/**
 * What the MCP server needs from the platform. The api app implements these; this package
 * never touches the database directly, so the agent-facing surface stays small and auditable.
 */
export interface Principal {
  userId: string;
  grantId: string;
  agentClientId: string;
  agentName: string;
  scopes: string[];
}

export interface VerifiedToken extends Principal {
  clientId: string;
  resource: string;
  expiresAt: number;
}

/** Thrown by services; `code` is part of the public tool contract. */
export interface CodedError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface PlatformPorts {
  verifyAccessToken(token: string): Promise<VerifiedToken | null>;
  searchCatalog(q: { query?: string | undefined; category?: string | undefined; max_face_value_inr?: number | undefined }): Promise<unknown[]>;
  getQuote(p: Principal, sku: string, faceValueInr: number): Promise<Record<string, unknown>>;
  createOrder(p: Principal, quoteId: string, idempotencyKey: string): Promise<Record<string, unknown>>;
  getOrderStatus(p: Principal, orderId: string): Promise<Record<string, unknown>>;
  getLimits(p: Principal): Promise<Record<string, unknown>>;
  isCodedError(e: unknown): e is CodedError;
}
