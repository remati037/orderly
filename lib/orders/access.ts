// Circle access Orderly granted per order (circle_grants rows), for the
// "Pristup" badge on the orders list and the Dashboard live feed.

import type { SupabaseClient } from "@supabase/supabase-js";

export interface OrderAccess {
  ok: number;
  error: number;
  granted_at: string | null;
  last_error: string | null;
}

export async function loadOrderAccess(
  supabase: SupabaseClient,
  orderIds: string[]
): Promise<Record<string, OrderAccess>> {
  const access: Record<string, OrderAccess> = {};
  if (!orderIds.length) return access;
  const { data: grants } = await supabase
    .from("circle_grants")
    .select("order_id, status, granted_at, last_error")
    .in("order_id", orderIds);
  for (const g of grants ?? []) {
    const a = (access[g.order_id] ??= { ok: 0, error: 0, granted_at: null, last_error: null });
    if (g.status === "ok") {
      a.ok++;
      if (g.granted_at && (!a.granted_at || g.granted_at < a.granted_at)) a.granted_at = g.granted_at;
    } else {
      a.error++;
      a.last_error = g.last_error ?? a.last_error;
    }
  }
  return access;
}
