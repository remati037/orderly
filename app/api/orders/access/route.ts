import { NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/auth/roles";
import { adminClient } from "@/lib/supabase/admin";
import { loadOrderAccess } from "@/lib/orders/access";

// Circle access per order for the Dashboard live feed: GET ?ids=uuid,uuid (max 50).
export async function GET(request: NextRequest) {
  const { error: authError } = await requireRole(["owner"]);
  if (authError) return authError;

  const ids = (new URL(request.url).searchParams.get("ids") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[0-9a-f-]{36}$/i.test(s))
    .slice(0, 50);

  const access = await loadOrderAccess(adminClient(), ids);
  return NextResponse.json({ access });
}
