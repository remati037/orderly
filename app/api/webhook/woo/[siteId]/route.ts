import { NextRequest, NextResponse } from "next/server";
import { adminClient } from "@/lib/supabase/admin";
import { normalizeWooOrder, isStripeFunnelCopy } from "@/lib/sync/normalize-woo-order";
import { upsertWooOrder, upsertCustomer, logSync } from "@/lib/sync/db";
import { verifyHmacSignature } from "@/lib/sync/hmac-signature";
import { syncWooOrderRefunds } from "@/lib/sync/refunds-db";
import { markWooOrdersTrashed } from "@/lib/sync/sync-woo-site";
import { processOrderCircleAccess } from "@/lib/circle/access";
import { processOrderMailerLite } from "@/lib/mailerlite/buyers";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ siteId: string }> }
) {
  const { siteId } = await params;
  // adminClient() uses SUPABASE_SERVICE_ROLE_KEY — required for webhook routes (no auth user)
  const supabase = adminClient();

  try {
    const rawBody = await request.text();
    const signature = request.headers.get("x-wc-webhook-signature");

    // ── 1. Fetch site ──────────────────────────────────────────────────────────
    const { data: site, error: siteError } = await supabase
      .from("sites")
      .select("*")
      .eq("id", siteId)
      .single();

    if (siteError || !site) {
      console.error(`[woo-webhook] Site not found: siteId=${siteId}`, siteError?.message);
      return NextResponse.json({ ok: true }, { status: 200 });
    }

    console.log(`[woo-webhook] Site resolved: "${site.name}" (${siteId})`);

    // ── 2. Verify signature ────────────────────────────────────────────────────
    // WooCommerce's delivery ping on webhook creation is unsigned
    // (form body "webhook_id=123") and must get a 2xx or the webhook won't save.
    if (!signature && /^webhook_id=\d+$/.test(rawBody.trim())) {
      return NextResponse.json({ ok: true }, { status: 200 });
    }

    if (!verifyHmacSignature(rawBody, signature, site.consumer_secret, "base64")) {
      console.error(
        `[woo-webhook] ${signature ? "Signature mismatch" : "Missing signature"} for site "${site.name}" — rejecting payload`
      );
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }

    // ── 3. Parse payload ───────────────────────────────────────────────────────
    const order = JSON.parse(rawBody);

    // order.deleted (trash or permanent delete) carries only the id.
    if (request.headers.get("x-wc-webhook-topic") === "order.deleted" || order.status === "trash") {
      const n = await markWooOrdersTrashed(supabase, siteId, [String(order.id)]);
      console.log(`[woo-webhook] order ${order.id} deleted in Woo → ${n} marked trash`);
      return NextResponse.json({ ok: true }, { status: 200 });
    }
    console.log(
      `[woo-webhook] Payload parsed: woo_order_id=${order.id}, status="${order.status}", total=${order.total}, customer="${order.billing?.email}"`
    );

    if (isStripeFunnelCopy(order)) {
      console.log(`[woo-webhook] order ${order.id} is a funnel copy of a Stripe payment → skipped`);
      return NextResponse.json({ ok: true }, { status: 200 });
    }

    const normalized = await normalizeWooOrder(
      supabase,
      order,
      siteId,
      site.default_margin_percent ?? 100
    );

    // ── 4. Upsert order ────────────────────────────────────────────────────────
    const orderId = await upsertWooOrder(supabase, normalized);

    if (!orderId) {
      console.error(`[woo-webhook] Order upsert failed: woo_order_id=${order.id}, site="${site.name}"`);
      await logSync(supabase, siteId, "webhook", "error", 0, "Order upsert failed");
      return NextResponse.json({ ok: true }, { status: 200 });
    }

    console.log(`[woo-webhook] Order upserted: internal_id=${orderId}, woo_order_id=${order.id}, net_profit=${normalized.orderRow.net_profit}`);

    // A refund arrives as order.updated with a new entry in order.refunds.
    await syncWooOrderRefunds(supabase, site, order, orderId);

    // ── 5. Upsert customer ─────────────────────────────────────────────────────
    if (normalized.orderRow.customer_email) {
      await upsertCustomer(
        supabase,
        normalized.orderRow.customer_email,
        normalized.orderRow.customer_name,
        normalized.orderRow.customer_city
      );
    }

    // Paid order with a Circle-mapped product → create the member + grant access.
    // Never fails the webhook; the daily cron sweep retries errors.
    await processOrderCircleAccess(supabase, orderId).catch((e) =>
      console.error("[woo-webhook] circle access failed:", e)
    );
    // Paid order with a MailerLite-mapped product → add the buyer to the group.
    await processOrderMailerLite(supabase, orderId).catch((e) =>
      console.error("[woo-webhook] mailerlite failed:", e)
    );

    await logSync(supabase, siteId, "webhook", "success", 1);
    console.log(`[woo-webhook] Done — woo_order_id=${order.id} processed successfully`);
  } catch (err) {
    console.error("[woo-webhook] Unhandled error:", err);
    await logSync(supabase, siteId, "webhook", "error", 0, String(err)).catch(() => {});
  }

  // Always 2xx: WooCommerce doesn't retry failed deliveries, it only counts them
  // and disables the webhook after 5 in a row. Missed orders are recovered by the
  // daily /api/cron/sync-all pull instead.
  return NextResponse.json({ ok: true }, { status: 200 });
}
