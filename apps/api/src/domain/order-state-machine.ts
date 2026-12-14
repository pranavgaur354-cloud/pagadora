/**
 * Order lifecycle (spec §5.10). This module is the ONLY place that decides whether a
 * status change is legal; the DB layer calls assertTransition before writing.
 *
 *   QUOTED -> PENDING_APPROVAL -> FUNDED -> FULFILLING -> FULFILLED -> SETTLED
 *   PENDING_APPROVAL -> EXPIRED
 *   FUNDED -> REFUNDING -> REFUNDED
 *   FULFILLING -> FAILED -> REFUNDING
 */
export const ORDER_STATUSES = [
  "QUOTED", "PENDING_APPROVAL", "FUNDED", "FULFILLING", "FULFILLED", "SETTLED",
  "EXPIRED", "REFUNDING", "REFUNDED", "FAILED",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

const TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  QUOTED: ["PENDING_APPROVAL"],
  PENDING_APPROVAL: ["FUNDED", "EXPIRED"],
  FUNDED: ["FULFILLING", "REFUNDING"],
  FULFILLING: ["FULFILLED", "FAILED"],
  FULFILLED: ["SETTLED"],
  FAILED: ["REFUNDING"],
  REFUNDING: ["REFUNDED"],
  SETTLED: [],
  EXPIRED: [],
  REFUNDED: [],
};

export class IllegalTransitionError extends Error {
  readonly code = "ILLEGAL_TRANSITION";
  constructor(readonly from: OrderStatus, readonly to: OrderStatus) {
    super(`illegal order transition ${from} -> ${to}`);
  }
}

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}

export function isTerminal(s: OrderStatus): boolean {
  return TRANSITIONS[s].length === 0;
}

export function nextStatuses(s: OrderStatus): readonly OrderStatus[] {
  return TRANSITIONS[s];
}
