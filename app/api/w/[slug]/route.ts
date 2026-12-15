import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { fetchWidgetData, summarizeWidget } from "@/lib/stats/widget";
import { adminClient } from "@/lib/supabase/admin";
import { loadFxSettings } from "@/lib/utils/fx";

// Public sales aggregates for a widget: no auth header, no customer data.
// The repo is public, so the path itself can't be written here. The slug's
// SHA-256 hex is in settings.widget_slug_sha256; any other slug is a 404.
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const supabase = adminClient();

  const { data: setting, error: settingError } = await supabase
    .from("settings")
    .select("value")
    .eq("key", "widget_slug_sha256")
    .maybeSingle();
  if (settingError) return fail("widget settings", settingError);

  const expected = Buffer.from(typeof setting?.value === "string" ? setting.value : "", "hex");
  const given = createHash("sha256").update(slug).digest();
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return NextResponse.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });

  const now = new Date();
  const [fx, data] = await Promise.all([loadFxSettings(supabase), fetchWidgetData(supabase, now)]);
  if (data.error) return fail("widget data", data.error);

  return NextResponse.json(
    { at: now.toISOString(), currency: fx.baseCurrency, ...summarizeWidget(data.orders, data.refunds, fx.rates, now) },
    { headers: { "Cache-Control": "public, s-maxage=60" } }
  );
}

// Database messages stay in the logs; the caller is anonymous.
function fail(what: string, error: unknown) {
  console.error(`${what} failed`, error);
  return NextResponse.json({ error: "Unavailable" }, { status: 500, headers: { "Cache-Control": "no-store" } });
}
