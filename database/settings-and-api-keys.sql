/* ============================================================
   NotifyPro — Settings + API keys migration

   Run once in Supabase SQL Editor AFTER schema.sql.
   Safe to re-run.

   1. Adds the business, timezone and notification columns the
      Settings page saves to profiles.
   2. Locks profiles so users can only update their own profile
      fields. Before this, the "Users can update their own profile"
      policy let any signed-in user set their own wallet_balance,
      plan or sms_limit from the browser.
   3. Adds a sender_ids table for Sender ID requests.
   4. Locks api_keys so users can rename or revoke a key but not
      change its hash or prefix after creation.
============================================================ */


-- ── 1. PROFILE COLUMNS ────────────────────────────────────────
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS rc_number          TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS industry           TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS business_address   TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS business_state     TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS business_phone     TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS website            TEXT;
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS timezone           TEXT NOT NULL DEFAULT 'Africa/Lagos';
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS notification_prefs JSONB NOT NULL DEFAULT '{
  "campaign_completed": true,
  "delivery_failures": true,
  "low_balance": true,
  "monthly_summary": false,
  "api_key_access": true,
  "new_device_login": true
}'::jsonb;


-- ── 2. PROFILE UPDATE: ONLY USER-EDITABLE COLUMNS ─────────────
-- Row-level policy still limits updates to the user's own row.
-- Column grants limit which fields they can touch.
REVOKE UPDATE ON profiles FROM anon, authenticated;
GRANT UPDATE (
  first_name, last_name, phone,
  business_name, rc_number, industry, business_address,
  business_state, business_phone, website,
  timezone, notification_prefs
) ON profiles TO authenticated;


-- ── 3. SENDER IDS ─────────────────────────────────────────────
-- Users request a sender name; an admin (service role) approves it.
CREATE TABLE IF NOT EXISTS sender_ids (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID        NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  name        TEXT        NOT NULL CHECK (name ~ '^[A-Za-z0-9 ]{3,11}$'),
  use_case    TEXT        NOT NULL DEFAULT 'Transactional'
                          CHECK (use_case IN ('Promotions', 'Transactional', 'OTP', 'Customer Service')),
  status      TEXT        NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ,
  UNIQUE (user_id, name)
);

CREATE INDEX IF NOT EXISTS idx_sender_ids_user_id ON sender_ids (user_id);

ALTER TABLE sender_ids ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users view their own sender IDs"    ON sender_ids;
DROP POLICY IF EXISTS "Users request sender IDs"           ON sender_ids;
DROP POLICY IF EXISTS "Users remove their own sender IDs"  ON sender_ids;

CREATE POLICY "Users view their own sender IDs"
  ON sender_ids FOR SELECT USING (auth.uid() = user_id);

-- New requests must start as pending; only the service role can approve.
CREATE POLICY "Users request sender IDs"
  ON sender_ids FOR INSERT
  WITH CHECK (auth.uid() = user_id AND status = 'pending' AND reviewed_at IS NULL);

CREATE POLICY "Users remove their own sender IDs"
  ON sender_ids FOR DELETE USING (auth.uid() = user_id);

-- No UPDATE policy: users can't change status.


-- ── 4. API KEYS: RENAME / REVOKE ONLY ─────────────────────────
-- Keys are generated in the browser; only the SHA-256 hash and the
-- display prefix are stored. The full key is shown once.
REVOKE UPDATE ON api_keys FROM anon, authenticated;
GRANT UPDATE (name, is_active) ON api_keys TO authenticated;

COMMENT ON COLUMN api_keys.key_hash IS 'SHA-256 hex digest of the full key';
