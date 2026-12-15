import { SupabaseClient } from "@supabase/supabase-js";
import { PAID_STATUSES, orderKeptShare } from "@/lib/metrics";
import { fetchAll } from "@/lib/supabase/fetch-all";
import { toBase } from "@/lib/utils/fx";
import { belgradeDate, shiftBelgrade } from "@/lib/utils/tz";

// Same definitions as the dashboard KPIs (lib/metrics): revenue is paid orders
// minus refunds made in the period, so a refund lowers the day it was made on,
// not the day of its order. Days and hours can therefore be negative.
const DAYS = 7;
const TOP_PRODUCTS = 5;

// No customer columns here: the response is public.
const COLUMNS = "created_at, total, refunded_total, currency, order_items(product_name, price, quantity)";

export interface WidgetOrder {
  created_at: string;
  total: number | null;
  refunded_total: number | null;
  currency: string | null;
  order_items: { product_name: string | null; price: number | null; quantity: number | null }[];
}

export interface WidgetRefund {
  refunded_at: string;
  amount: number;
  currency: string;
}

interface Totals {
  revenue: number;
  orders: number;
}

export interface WidgetStats {
  today: Totals;
  yesterdaySameTime: Totals;
  yesterday: Totals;
  hourly: number[];
  last7: (Totals & { date: string })[];
  topProducts: (Totals & { name: string })[];
}

const hourFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Belgrade", hour: "2-digit", hourCycle: "h23" });
const round = (n: number) => Math.round(n * 100) / 100;

export async function fetchWidgetData(supabase: SupabaseClient, now: Date) {
  // A day more than needed; summarizeWidget picks the exact Belgrade days.
  const from = shiftBelgrade(now.toISOString(), { days: -DAYS });
  const to = now.toISOString();
  const [orders, refunds] = await Promise.all([
    fetchAll<WidgetOrder>(() =>
      supabase.from("orders").select(COLUMNS).in("status", PAID_STATUSES)
        .gte("created_at", from).lte("created_at", to).order("id")
    ),
    fetchAll<WidgetRefund>(() =>
      supabase.from("refunds").select("refunded_at, amount, currency")
        .gte("refunded_at", from).lte("refunded_at", to).order("id")
    ),
  ]);
  return { orders: orders.data, refunds: refunds.data, error: orders.error ?? refunds.error };
}

/** Aggregates for the public widget. Days and hours are Belgrade local time. */
export function summarizeWidget(
  orders: WidgetOrder[],
  refunds: WidgetRefund[],
  rates: Record<string, number>,
  now: Date
): WidgetStats {
  const nowIso = now.toISOString();
  const days = Array.from({ length: DAYS }, (_, i) => belgradeDate(shiftBelgrade(nowIso, { days: i - DAYS + 1 })));
  const today = days[DAYS - 1];
  const yesterday = days[DAYS - 2];
  const sameTime = new Date(shiftBelgrade(nowIso, { days: -1 })).getTime();

  const byDay = new Map<string, Totals>(days.map((d) => [d, { revenue: 0, orders: 0 }]));
  const yesterdaySameTime: Totals = { revenue: 0, orders: 0 };
  const hourly = Array<number>(24).fill(0);
  const products = new Map<string, Totals>();

  const add = (t: Totals, revenue: number) => {
    t.revenue += revenue;
    t.orders += 1;
  };

  for (const o of orders) {
    const at = new Date(o.created_at);
    const date = belgradeDate(at);
    const day = byDay.get(date);
    if (!day) continue;

    const currency = o.currency ?? "RSD";
    const revenue = toBase(Number(o.total ?? 0), currency, rates);
    add(day, revenue);
    if (date === yesterday && at.getTime() <= sameTime) add(yesterdaySameTime, revenue);
    if (date !== today) continue;

    hourly[Number(hourFmt.format(at))] += revenue;

    // One order counts once per product, even with several lines of it. Refunds
    // reduce their own order here, like the top products list in Orderly.
    const lines = new Map<string, number>();
    const keep = orderKeptShare(o);
    for (const item of o.order_items) {
      const name = publicName(item.product_name);
      const amount = toBase(Number(item.price ?? 0) * (item.quantity ?? 1) * keep, currency, rates);
      lines.set(name, (lines.get(name) ?? 0) + amount);
    }
    for (const [name, amount] of lines) {
      let p = products.get(name);
      if (!p) products.set(name, (p = { revenue: 0, orders: 0 }));
      add(p, amount);
    }
  }

  for (const r of refunds) {
    const at = new Date(r.refunded_at);
    const date = belgradeDate(at);
    const day = byDay.get(date);
    if (!day) continue;

    const amount = toBase(Number(r.amount), r.currency, rates);
    day.revenue -= amount;
    if (date === yesterday && at.getTime() <= sameTime) yesterdaySameTime.revenue -= amount;
    if (date === today) hourly[Number(hourFmt.format(at))] -= amount;
  }

  const out = (t: Totals): Totals => ({ revenue: round(t.revenue), orders: t.orders });
  return {
    today: out(byDay.get(today)!),
    yesterdaySameTime: out(yesterdaySameTime),
    yesterday: out(byDay.get(yesterday)!),
    hourly: hourly.map(round),
    last7: days.map((date) => ({ date, ...out(byDay.get(date)!) })),
    topProducts: [...products]
      .sort(([, a], [, b]) => b.revenue - a.revenue)
      .slice(0, TOP_PRODUCTS)
      .map(([name, t]) => ({ name, ...out(t) })),
  };
}

// Stripe descriptions can be free text; never let an email through as a "product".
function publicName(name: string | null): string {
  return !name || name.includes("@") ? "Nepoznat proizvod" : name;
}
