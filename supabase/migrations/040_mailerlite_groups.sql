-- =============================================================
-- Orderly — MailerLite buyer groups
--
-- A paid order matching a rule in settings.mailerlite_groups adds the buyer to
-- the rule's MailerLite group (lib/mailerlite/buyers.ts). One row per
-- (email, group): renewals don't call MailerLite again, errors are retried by
-- the daily cron sweep. The API key is service_secrets.mailerlite.api_key.
--
-- First rule set: every AI Profit Lab buyer → "AI Profit Lab Kupci ✅"
-- (Circle paywalls and direct Stripe on the AI Profit Lab site, plus the
-- Vladsdigital Woo order bumps / upsells). Buyers before enabled_from were
-- added by hand on 2026-11-30.
-- =============================================================

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.mailerlite_adds (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000001'
                REFERENCES public.organizations(id),
  email       TEXT NOT NULL,
  group_id    TEXT NOT NULL,
  order_id    UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  status      TEXT NOT NULL CHECK (status IN ('ok','error')),
  attempts    INTEGER NOT NULL DEFAULT 1,
  last_error  TEXT,
  added_at    TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (email, group_id)
);

CREATE INDEX IF NOT EXISTS idx_mailerlite_adds_status ON public.mailerlite_adds (status, updated_at);

ALTER TABLE public.mailerlite_adds ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_all" ON public.mailerlite_adds;
CREATE POLICY "service_role_all" ON public.mailerlite_adds FOR ALL TO service_role USING (true);
DROP POLICY IF EXISTS "org_read" ON public.mailerlite_adds;
CREATE POLICY "org_read" ON public.mailerlite_adds FOR SELECT TO authenticated
  USING (org_id = public.current_org_id());
REVOKE ALL ON public.mailerlite_adds FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.mailerlite_adds FROM authenticated;

INSERT INTO settings (key, value) VALUES (
  'mailerlite_groups',
  jsonb_build_object(
    'enabled', true,
    'enabled_from', '2026-11-30T14:45:00Z',
    'rules', jsonb_build_array(
      jsonb_build_object(
        'site_id', '53ce8115-be93-4097-934b-ed7b6f5f4bad',
        'group_id', '188444546729772041',
        'group_name', 'AI Profit Lab Kupci ✅',
        'product_name_prefix', jsonb_build_array('AI Profit Lab', 'Webinar Ponuda'),
        'stripe_product', 'apl_membership'
      ),
      jsonb_build_object(
        'site_id', '45b41f91-3a3d-43bf-a34e-e7c1892b68cb',
        'group_id', '188444546729772041',
        'group_name', 'AI Profit Lab Kupci ✅',
        'product_name_prefix', 'AI Profit Lab',
        'woo_product_id', jsonb_build_array(44806, 45521)
      )
    )
  )
) ON CONFLICT (key) DO NOTHING;
