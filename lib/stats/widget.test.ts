import { describe, expect, it } from "vitest";
import { summarizeWidget, type WidgetOrder } from "./widget";

const rates = { EUR: 1, RSD: 0.01 };
const NOW = new Date("2026-12-15T11:30:00Z"); // 12:30 in Belgrade

const order = (created_at: string, total: number, extra: Partial<WidgetOrder> = {}): WidgetOrder => ({
  created_at, total, refunded_total: 0, currency: "EUR",
  order_items: [{ product_name: "A", price: total, quantity: 1 }],
  ...extra,
});

describe("summarizeWidget", () => {
  it("starts the day at Belgrade midnight and buckets by local hour", () => {
    const s = summarizeWidget(
      [order("2026-12-14T22:59:59Z", 10), order("2026-12-14T23:00:00Z", 20), order("2026-12-15T11:00:00Z", 5)], [], rates, NOW);
    expect(s.today).toEqual({ revenue: 25, orders: 2 });
    expect(s.yesterday).toEqual({ revenue: 10, orders: 1 });
    expect(s.hourly).toHaveLength(24);
    expect(s.hourly[0]).toBe(20);
    expect(s.hourly[12]).toBe(5);
  });

  it("compares with yesterday up to the same clock time", () => {
    const s = summarizeWidget([order("2026-12-14T11:30:00Z", 10), order("2026-12-14T11:31:00Z", 7)], [], rates, NOW);
    expect(s.yesterdaySameTime).toEqual({ revenue: 10, orders: 1 });
    expect(s.yesterday).toEqual({ revenue: 17, orders: 2 });
  });

  it("returns 7 days, oldest first, ending today, and ignores older orders", () => {
    const s = summarizeWidget([order("2026-12-08T12:00:00Z", 99), order("2026-12-09T12:00:00Z", 3)], [], rates, NOW);
    expect(s.last7.map((d) => d.date)).toEqual(
      ["2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13", "2026-12-14", "2026-12-15"]);
    expect(s.last7[0]).toEqual({ date: "2026-12-09", revenue: 3, orders: 1 });
    expect(s.last7[1]).toEqual({ date: "2026-12-10", revenue: 0, orders: 0 });
  });

  it("keeps calendar days and clock time across the DST change", () => {
    // Clocks went back on 2026-10-25: 12:00 was 10:00Z the day before, 11:00Z after.
    const s = summarizeWidget(
      [order("2026-10-24T10:00:00Z", 1), order("2026-10-24T10:30:00Z", 2), order("2026-10-25T22:30:00Z", 4)],
      [], rates, new Date("2026-10-25T11:00:00Z"));
    expect(s.yesterdaySameTime).toEqual({ revenue: 1, orders: 1 });
    expect(s.hourly[23]).toBe(4);
  });

  it("converts currency", () => {
    const s = summarizeWidget([order("2026-12-15T08:00:00Z", 1000, { currency: "RSD" })], [], rates, NOW);
    expect(s.today).toEqual({ revenue: 10, orders: 1 });
  });

  it("subtracts a refund on the day and hour it was made, like the dashboard", () => {
    const refund = (refunded_at: string, amount: number) => ({ refunded_at, amount, currency: "EUR" });
    const s = summarizeWidget(
      [order("2026-12-12T08:00:00Z", 141, { refunded_total: 141 }), order("2026-12-15T08:00:00Z", 100, { refunded_total: 25 })],
      [refund("2026-12-15T10:10:00Z", 141), refund("2026-12-15T10:20:00Z", 25),
       refund("2026-12-14T11:00:00Z", 5), refund("2026-12-14T12:00:00Z", 7), refund("2026-12-01T12:00:00Z", 999)],
      rates, NOW);
    expect(s.today).toEqual({ revenue: -66, orders: 1 });
    expect(s.hourly[9]).toBe(100);
    expect(s.hourly[11]).toBe(-166);
    expect(s.yesterdaySameTime).toEqual({ revenue: -5, orders: 0 });
    expect(s.yesterday).toEqual({ revenue: -12, orders: 0 });
    expect(s.last7[3]).toEqual({ date: "2026-12-12", revenue: 141, orders: 1 });
    expect(s.topProducts).toEqual([{ name: "A", revenue: 75, orders: 1 }]);
  });

  it("gives the top 5 products, one order counted once each, and hides emails", () => {
    const items = ["A", "A", "B", "C", "D", "E", "F"].map((product_name, i) => ({ product_name, price: 10 - i, quantity: 1 }));
    const s = summarizeWidget([
      order("2026-12-15T08:00:00Z", 49, { order_items: items }),
      order("2026-12-15T08:00:00Z", 50, { order_items: [{ product_name: "kupac@x.rs", price: 50, quantity: 1 }] }),
    ], [], rates, NOW);
    expect(s.topProducts.map((p) => p.name)).toEqual(["Nepoznat proizvod", "A", "B", "C", "D"]);
    expect(s.topProducts[1]).toEqual({ name: "A", revenue: 19, orders: 1 });
  });
});
