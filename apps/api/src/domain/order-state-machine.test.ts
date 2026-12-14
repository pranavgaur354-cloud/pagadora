import { describe, expect, it } from "vitest";
import {
  ORDER_STATUSES, assertTransition, canTransition, isTerminal, nextStatuses, IllegalTransitionError, type OrderStatus,
} from "./order-state-machine.js";

const ALLOWED: Array<[OrderStatus, OrderStatus]> = [
  ["QUOTED", "PENDING_APPROVAL"],
  ["PENDING_APPROVAL", "FUNDED"],
  ["PENDING_APPROVAL", "EXPIRED"],
  ["FUNDED", "FULFILLING"],
  ["FUNDED", "REFUNDING"],
  ["FULFILLING", "FULFILLED"],
  ["FULFILLING", "FAILED"],
  ["FULFILLED", "SETTLED"],
  ["FAILED", "REFUNDING"],
  ["REFUNDING", "REFUNDED"],
];

describe("order state machine", () => {
  it("allows exactly the transitions in spec §5.10 and nothing else", () => {
    const allowed = new Set(ALLOWED.map(([a, b]) => `${a}>${b}`));
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        expect(canTransition(from, to), `${from} -> ${to}`).toBe(allowed.has(`${from}>${to}`));
      }
    }
  });

  it("throws a typed error on illegal transitions", () => {
    expect(() => assertTransition("QUOTED", "SETTLED")).toThrow(IllegalTransitionError);
    try { assertTransition("SETTLED", "REFUNDING"); } catch (e) {
      expect((e as IllegalTransitionError).code).toBe("ILLEGAL_TRANSITION");
    }
  });

  it("never lets a fulfilled order be refunded or an expired order be funded", () => {
    expect(canTransition("FULFILLED", "REFUNDING")).toBe(false);
    expect(canTransition("EXPIRED", "FUNDED")).toBe(false);
  });

  it("has SETTLED, EXPIRED and REFUNDED as the only terminal states", () => {
    expect(ORDER_STATUSES.filter(isTerminal).sort()).toEqual(["EXPIRED", "REFUNDED", "SETTLED"]);
  });

  it("lists next statuses for a state", () => {
    expect(nextStatuses("FUNDED")).toEqual(["FULFILLING", "REFUNDING"]);
    expect(nextStatuses("SETTLED")).toEqual([]);
  });
});
