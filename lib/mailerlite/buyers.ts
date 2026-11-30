// Adds buyers to MailerLite groups.
//
// A paid order (processing / completed) that matches a rule in
// settings.mailerlite_groups adds the buyer's email to the rule's group. Rules
// (all optional filters are OR-ed, site_id narrows the rule to one site):
//   { site_id?, group_id, group_name?,
//     product_name_prefix?: string | string[]   — an order line whose name starts with it (case-insensitive)
//     woo_product_id?:      number | number[]   — a Woo line item with that product id
//     stripe_product?:      string | string[] } — a Stripe invoice / Checkout line with that product
// The MailerLite API key lives in service_secrets.mailerlite = { "api_key": "…" }
// (settings is readable by every signed-in member).
//
// An existing subscriber is only added to the group: their fields and status are
// left alone, so someone who unsubscribed stays unsubscribed. A new subscriber
// is created with the buyer's first name. mailerlite_adds keeps one row per
// (email, group), so renewals don't call MailerLite again and someone removed
// from the group by hand isn't put back; errors are retried by the daily sweep.

import type { SupabaseClient } from "@supabase/supabase-js";
import { ensureStripeLines, isPaidStatus, type CachedStripeLine, type CircleRule } from "../circle/access.ts";

const API = "https://connect.mailerlite.com/api";
const SOURCES = ["woocommerce", "stripe"];

type Fetch = typeof fetch;

export interface MailerLiteRule {
  site_id?: string;
  group_id: string;
  group_name?: string;
  product_name_prefix?: string | string[];
  woo_product_id?: number | number[];
  stripe_product?: string | string[];
}

export interface MailerLiteConfig {
  enabled: boolean;
  // Orders created before this instant are never added (the backfill was done by hand).
  enabled_from: string | null;
  rules: MailerLiteRule[];
}

const list = <T>(v: T | T[] | undefined): T[] => (Array.isArray(v) ? v : v == null ? [] : [v]);

export function parseMailerLiteConfig(value: unknown): MailerLiteConfig {
  const v = (value ?? {}) as Partial<MailerLiteConfig>;
  return {
    enabled: v.enabled === true,
    enabled_from: typeof v.enabled_from === "string" ? v.enabled_from : null,
    rules: Array.isArray(v.rules) ? v.rules.filter((r) => r && String(r.group_id ?? "").trim() !== "") : [],
  };
}

// Group ids the order puts the buyer in.
export function matchMailerLiteGroups(
  order: {
    site_id: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    woo_data: any;
    item_names: string[];
  },
  rules: MailerLiteRule[]
): string[] {
  const names = order.item_names.map((n) => n.trim().toLowerCase());
  const wooIds = new Set<number>(
    (order.woo_data?.line_items ?? [])
      .map((i: { product_id?: number }) => Number(i.product_id))
      .filter((n: number) => Number.isFinite(n))
  );
  const stripeLines: CachedStripeLine[] = Array.isArray(order.woo_data?._orderly_lines) ? order.woo_data._orderly_lines : [];
  const groups = new Set<string>();
  for (const r of rules) {
    if (r.site_id && r.site_id !== order.site_id) continue;
    const prefixes = list(r.product_name_prefix).map((p) => String(p).trim().toLowerCase()).filter(Boolean);
    const products = new Set(list(r.stripe_product).map(String));
    const hit =
      prefixes.some((p) => names.some((n) => n.startsWith(p))) ||
      list(r.woo_product_id).some((id) => wooIds.has(Number(id))) ||
      stripeLines.some((l) => l.product != null && products.has(l.product));
    if (hit) groups.add(String(r.group_id).trim());
  }
  return [...groups];
}

async function mlCall(f: Fetch, apiKey: string, method: string, path: string, body?: unknown) {
  const res = await f(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { ok: res.ok, status: res.status, text: await res.text() };
}

// Adds the email to the group without touching an existing subscriber's fields
// or status. Throws with MailerLite's answer on failure.
export async function addToMailerLiteGroup(
  apiKey: string,
  args: { email: string; name: string; groupId: string },
  f: Fetch = fetch
): Promise<void> {
  const email = args.email.trim().toLowerCase();
  const found = await mlCall(f, apiKey, "GET", `/subscribers/${encodeURIComponent(email)}`);
  if (!found.ok && found.status !== 404) throw new Error(`MailerLite lookup ${found.status}: ${found.text.slice(0, 200)}`);

  if (found.ok) {
    const id = (JSON.parse(found.text || "{}") as { data?: { id?: string } }).data?.id;
    if (!id) throw new Error(`MailerLite lookup returned no subscriber id: ${found.text.slice(0, 200)}`);
    const added = await mlCall(f, apiKey, "POST", `/subscribers/${id}/groups/${args.groupId}`);
    if (!added.ok) throw new Error(`MailerLite add to group ${added.status}: ${added.text.slice(0, 200)}`);
    return;
  }

  const first = args.name.trim() && !args.name.includes("@") ? args.name.trim().split(/\s+/)[0] : "";
  const created = await mlCall(f, apiKey, "POST", "/subscribers", {
    email,
    groups: [args.groupId],
    ...(first ? { fields: { name: first } } : {}),
  });
  if (!created.ok) throw new Error(`MailerLite create ${created.status}: ${created.text.slice(0, 200)}`);
}

// ── Orchestration ─────────────────────────────────────────────────────────────

export type MailerLiteOutcome = "disabled" | "not-paid" | "no-match" | "too-old" | "no-key" | "no-email" | "done" | "partial";

async function loadConfig(supabase: SupabaseClient): Promise<MailerLiteConfig> {
  const { data } = await supabase.from("settings").select("value").eq("key", "mailerlite_groups").maybeSingle();
  return parseMailerLiteConfig(data?.value);
}

async function loadKey(supabase: SupabaseClient): Promise<string | null> {
  const { data } = await supabase.from("service_secrets").select("value").eq("key", "mailerlite").maybeSingle();
  const key = (data?.value as { api_key?: string } | undefined)?.api_key;
  return key?.trim() || null;
}

export async function processOrderMailerLite(
  supabase: SupabaseClient,
  orderId: string,
  opts: { config?: MailerLiteConfig; apiKey?: string | null; f?: Fetch } = {}
): Promise<MailerLiteOutcome> {
  const config = opts.config ?? (await loadConfig(supabase));
  if (!config.enabled || config.rules.length === 0) return "disabled";

  const { data: order } = await supabase
    .from("orders")
    .select("id, site_id, status, customer_email, customer_name, woo_data, source, created_at")
    .eq("id", orderId)
    .single();
  if (!order || !SOURCES.includes(order.source)) return "no-match";
  if (!isPaidStatus(order.status)) return "not-paid";
  if (config.enabled_from && new Date(order.created_at) < new Date(config.enabled_from)) return "too-old";

  try {
    await ensureStripeLines(supabase, order, config.rules as unknown as CircleRule[]);
  } catch (err) {
    console.error(`[mailerlite] Stripe line lookup failed for order ${orderId}:`, err);
    return "partial";
  }
  const { data: items } = await supabase.from("order_items").select("product_name").eq("order_id", orderId);
  const groups = matchMailerLiteGroups(
    { site_id: order.site_id, woo_data: order.woo_data, item_names: (items ?? []).map((i) => i.product_name ?? "") },
    config.rules
  );
  if (groups.length === 0) return "no-match";
  if (!order.customer_email) return "no-email";
  const email = order.customer_email.trim().toLowerCase();

  const apiKey = opts.apiKey !== undefined ? opts.apiKey : await loadKey(supabase);
  if (!apiKey) {
    console.error(`[mailerlite] no API key in service_secrets.mailerlite, order ${orderId} not added`);
    return "no-key";
  }

  const { data: existing } = await supabase
    .from("mailerlite_adds")
    .select("group_id, status, attempts")
    .eq("email", email)
    .in("group_id", groups);
  const byGroup = new Map((existing ?? []).map((g) => [String(g.group_id), g]));

  let failed = false;
  for (const groupId of groups) {
    const prev = byGroup.get(groupId);
    if (prev?.status === "ok") continue;
    const now = new Date().toISOString();
    try {
      await addToMailerLiteGroup(apiKey, { email, name: order.customer_name ?? "", groupId }, opts.f);
      await supabase.from("mailerlite_adds").upsert(
        { email, group_id: groupId, order_id: orderId, status: "ok", attempts: (prev?.attempts ?? 0) + 1, last_error: null, added_at: now, updated_at: now },
        { onConflict: "email,group_id" }
      );
      console.log(`[mailerlite] added ${email} to group ${groupId} (order ${orderId})`);
    } catch (err) {
      failed = true;
      console.error(`[mailerlite] add failed for order ${orderId}:`, err);
      await supabase.from("mailerlite_adds").upsert(
        { email, group_id: groupId, order_id: orderId, status: "error", attempts: (prev?.attempts ?? 0) + 1, last_error: String(err).slice(0, 500), updated_at: now },
        { onConflict: "email,group_id" }
      );
    }
  }
  return failed ? "partial" : "done";
}

// Daily safety net: paid Woo / Stripe orders of the last `days` days whose buyer
// isn't in their group yet (missed webhook, MailerLite outage, key added later).
export async function sweepMailerLite(
  supabase: SupabaseClient,
  days = 7
): Promise<{ checked: number; added: number; failed: number; skipped?: string }> {
  const config = await loadConfig(supabase);
  const stats = { checked: 0, added: 0, failed: 0 };
  if (!config.enabled || config.rules.length === 0) return stats;
  const apiKey = await loadKey(supabase);
  if (!apiKey) return { ...stats, skipped: "no MailerLite API key" };

  let since = new Date(Date.now() - days * 86_400_000).toISOString();
  if (config.enabled_from && config.enabled_from > since) since = config.enabled_from;
  const orders: { id: string }[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("orders")
      .select("id")
      .in("source", SOURCES)
      .in("status", ["processing", "completed"])
      .gte("created_at", since)
      .order("created_at")
      .order("id")
      .range(from, from + 999);
    if (error) throw error;
    orders.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }

  for (const o of orders) {
    const r = await processOrderMailerLite(supabase, o.id, { config, apiKey });
    if (r === "no-match" || r === "not-paid" || r === "too-old") continue;
    stats.checked++;
    if (r === "done") stats.added++;
    else if (r === "partial") stats.failed++;
  }
  return stats;
}
