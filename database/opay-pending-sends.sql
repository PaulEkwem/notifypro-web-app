-- ============================================================
-- NotifyPro — OPay pay-per-send
-- Run this in Supabase SQL Editor.
--
-- A pending_sends row holds one paid-for send while the customer
-- is on the OPay checkout page. create-opay-order inserts it,
-- opay-webhook sends the SMS once OPay confirms the payment.
--
-- If you already ran the April draft of this file, its table has a
-- different shape. Drop it first (it only holds unpaid orders):
--   DROP TABLE IF EXISTS public.pending_sends;
-- ============================================================

CREATE TABLE IF NOT EXISTS public.pending_sends (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  opay_ref         text        NOT NULL UNIQUE,
  send_list        jsonb       NOT NULL,              -- [{ to, message }], built and validated server-side
  is_personalised  boolean     NOT NULL DEFAULT false,
  campaign_name    text,
  sender_id        text,
  total_units      integer     NOT NULL CHECK (total_units > 0),
  cost_ngn         integer     NOT NULL CHECK (cost_ngn > 0),  -- SMS cost, computed server-side, ₦6 per SMS unit
  vat_ngn          integer     NOT NULL DEFAULT 0,             -- 7.5% VAT on cost_ngn
  fee_ngn          integer     NOT NULL DEFAULT 0,             -- 1.5% processing fee, max ₦2,000
  charged_ngn      integer     NOT NULL CHECK (charged_ngn >= cost_ngn),  -- what OPay charges: cost + VAT + fee
  status           text        NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'sending', 'sent', 'partial', 'failed', 'cancelled')),
  total_sent       integer     NOT NULL DEFAULT 0,
  refunded_ngn     integer     NOT NULL DEFAULT 0,    -- unsent part, credited to the wallet
  opay_order_no    text,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  paid_at          timestamptz,
  sent_at          timestamptz
);

CREATE INDEX IF NOT EXISTS idx_pending_sends_user ON public.pending_sends(user_id);

ALTER TABLE public.pending_sends ENABLE ROW LEVEL SECURITY;

-- The draft version of this file let users insert/update their own rows.
DROP POLICY IF EXISTS "Users can manage own pending sends" ON public.pending_sends;

-- Users may only read their own rows (send.html polls the status after checkout).
-- All writes go through the edge functions with the service role key.
DROP POLICY IF EXISTS "Users can read own pending sends" ON public.pending_sends;
CREATE POLICY "Users can read own pending sends"
  ON public.pending_sends FOR SELECT
  USING (auth.uid() = user_id);
