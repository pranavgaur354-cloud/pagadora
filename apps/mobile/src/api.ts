export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: { ...(init.body ? { "content-type": "application/json" } : {}), "x-requested-with": "agentic-pay", ...init.headers },
  });
  const body = res.headers.get("content-type")?.includes("json") ? await res.json() : {};
  if (!res.ok) throw new ApiError(res.status, body.error ?? "ERROR", body.message ?? `Request failed (${res.status})`);
  return body as T;
}

export interface Summary {
  order_id: string; merchant: string; item: string; face_value_inr: number; fee_inr: number; gst_inr: number;
  tds_inr: number; total_inr: number; total_usdc: string; expires_at: string;
  agent: { name: string; client_id: string; scopes: string[] };
}
export interface Approval { id: string; status: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED"; expires_at: string; summary: Summary }
export interface Agent { id: string; name: string; client_id: string; scopes: string[]; created_at: string; last_token_at: string | null }
export interface Order { id: string; status: string; created_at: string; sku: string; item_inr: string; total_usdc: string; agent: string | null }
export interface Me { id: string; kyc_status: string; wallets: string[] }

const post = (body?: unknown): RequestInit => ({ method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

export const api = {
  me: () => req<Me>("/api/me"),
  challenge: (address: string) => req<{ nonce: string; message: string }>(`/api/auth/challenge?address=${encodeURIComponent(address)}`),
  signIn: (b: { address: string; nonce: string; signature: string; consentVersion?: string }) => req<{ userId: string; created: boolean }>("/api/auth/siws", post(b)),
  logout: () => req("/api/auth/logout", post()),
  pending: () => req<Approval[]>("/api/approvals"),
  approval: (id: string) => req<Approval>(`/api/approvals/${id}`),
  reject: (id: string) => req(`/api/approvals/${id}/reject`, post()),
  payTx: (id: string, account: string) => req<{ transaction: string; message: string }>(`/pay/${id}`, post({ account })),
  submit: (id: string, transaction: string) => req<{ signature: string }>(`/api/approvals/${id}/submit`, post({ transaction })),
  orders: () => req<Order[]>("/api/orders"),
  agents: () => req<Agent[]>("/api/agents"),
  disconnect: (id: string) => req(`/api/agents/${id}`, { method: "DELETE" }),
  pushKey: () => req<{ publicKey: string | null }>("/api/push/key"),
  subscribePush: (s: PushSubscriptionJSON) => req("/api/push/subscribe", post(s)),
};
