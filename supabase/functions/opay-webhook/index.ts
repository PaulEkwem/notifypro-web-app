// @ts-nocheck
// NotifyPro — opay-webhook Edge Function
//
// OPay calls this (callbackUrl) when a checkout's status changes.
// Deploy with JWT verification off, since OPay sends no Supabase token:
//   supabase functions deploy opay-webhook --no-verify-jwt
//
// What it trusts, in order:
//   1. OPAY_SECRET_KEY must be set, or every request is rejected.
//   2. The callback's sha512 signature must match.
//   3. The payment is re-checked with OPay's status API, and the amount
//      paid must equal the cost we stored when the order was created.
//   4. The pending_sends row is claimed atomically (pending → sending),
//      so a repeated callback can never send twice.

import { createClient } from "npm:@supabase/supabase-js@2";
import { verifyCallbackSignature, queryCashierStatus } from "../_shared/opay.ts";
import { sendViaTermii, RATE_PER_UNIT } from "../_shared/sms.ts";

const respond = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return respond({ error: "Method not allowed" }, 405);

  // ── 1. Secret must be configured ──
  const OPAY_SECRET_KEY = Deno.env.get("OPAY_SECRET_KEY");
  if (!OPAY_SECRET_KEY) {
    console.error("OPAY_SECRET_KEY not set — rejecting OPay callback");
    return respond({ error: "Webhook not configured" }, 503);   // non-2xx so OPay retries once it is set
  }

  let body;
  try { body = JSON.parse(await req.text()); } catch { return respond({ error: "Invalid JSON" }, 400); }

  // ── 2. Signature ──
  if (!verifyCallbackSignature(body, OPAY_SECRET_KEY)) {
    console.error("OPay callback signature mismatch — rejected");
    return respond({ error: "Invalid signature" }, 401);
  }

  const reference = body.payload?.reference;
  if (!reference) return respond({ error: "No reference" }, 400);

  const admin = createClient(
    Deno.env.get("SUPABASE_URL"),
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")
  );

  try {
    const { data: pending, error: fetchErr } = await admin
      .from("pending_sends").select("*").eq("opay_ref", reference).maybeSingle();

    if (fetchErr) {
      console.error("pending_sends lookup error:", fetchErr.message);
      return respond({ error: "Lookup failed" }, 500);   // let OPay retry
    }
    if (!pending) {
      console.warn("OPay callback for unknown reference:", reference);
      return respond({ status: "ignored" });
    }
    if (pending.status !== "pending") {
      return respond({ status: "already processed" });
    }

    // ── 3. Ask OPay directly; don't trust the callback body for the money ──
    const statusRes = await queryCashierStatus(reference);
    if (statusRes?.code !== "00000" || !statusRes.data) {
      console.error("OPay status query failed:", JSON.stringify(statusRes));
      return respond({ error: "Status query failed" }, 502);   // let OPay retry
    }

    const opayStatus = String(statusRes.data.status || "").toUpperCase();

    if (opayStatus === "FAIL" || opayStatus === "CLOSE") {
      await admin.from("pending_sends")
        .update({ status: "failed", error: statusRes.data.failureReason || `OPay status ${opayStatus}` })
        .eq("id", pending.id).eq("status", "pending");
      return respond({ status: "ok" });
    }
    if (opayStatus !== "SUCCESS") {
      // INITIAL / PENDING. If the callback already claims SUCCESS, answer
      // non-2xx so OPay retries once its status API catches up.
      const claimsSuccess = String(body.payload?.status || "").toUpperCase() === "SUCCESS";
      return claimsSuccess ? respond({ error: "Not settled yet" }, 409) : respond({ status: "waiting" });
    }

    const paidKobo = Number(statusRes.data.amount?.total);
    const currency = statusRes.data.amount?.currency;
    if (currency !== "NGN" || paidKobo !== pending.charged_ngn * 100) {
      console.error(`OPay amount mismatch for ${reference}: paid ${paidKobo} ${currency}, expected ${pending.charged_ngn * 100} NGN`);
      await admin.from("pending_sends")
        .update({ status: "failed", error: "Amount mismatch — contact support" })
        .eq("id", pending.id).eq("status", "pending");
      return respond({ status: "ok" });
    }

    // ── 4. Claim the row; only one callback can win this update ──
    const { data: claimed } = await admin.from("pending_sends")
      .update({ status: "sending", paid_at: new Date().toISOString() })
      .eq("id", pending.id).eq("status", "pending")
      .select("id");
    if (!claimed || claimed.length === 0) return respond({ status: "already processed" });

    // Send after replying, so OPay isn't left waiting on thousands of SMS.
    const work = deliver(admin, pending).catch(err => console.error("OPay deliver error:", err));
    if (typeof EdgeRuntime !== "undefined" && EdgeRuntime.waitUntil) EdgeRuntime.waitUntil(work);
    else await work;

    return respond({ status: "ok" });

  } catch (err) {
    console.error("opay-webhook unexpected error:", err);
    return respond({ error: "Unexpected error" }, 500);
  }
});

// Sends the paid-for SMS, logs the campaign, and credits the wallet with
// the SMS cost of anything that could not be sent (VAT and fee are not
// credited, the same as a Monnify top-up), so the customer never loses credit.
async function deliver(admin, pending) {
  const userId   = pending.user_id;
  const sendList = pending.send_list;
  const now      = () => new Date().toISOString();

  const TERMII_API_KEY = Deno.env.get("TERMII_API_KEY");
  let result = { totalSent: 0, sentRecords: [], lastError: "SMS service not configured" };
  if (TERMII_API_KEY) {
    const from = (pending.sender_id || Deno.env.get("TERMII_SENDER_ID") || "N-Alert").trim();
    result = await sendViaTermii(sendList, pending.is_personalised, from, TERMII_API_KEY);
  } else {
    console.error("TERMII_API_KEY not set — crediting wallet instead of sending");
  }

  const { totalSent, sentRecords, lastError } = result;
  const sentUnits  = sentRecords.reduce((n, r) => n + (r.parts || 1), 0);
  const actualCost = sentUnits * RATE_PER_UNIT;
  const refund     = Math.max(0, pending.cost_ngn - actualCost);

  if (refund > 0) {
    const { error: creditErr } = await admin.rpc("credit_wallet_atomic", { p_user_id: userId, p_amount: refund });
    if (creditErr) console.error(`Wallet refund of ₦${refund} failed for ${pending.opay_ref}:`, creditErr.message);
  }

  await admin.from("pending_sends").update({
    status:       totalSent === 0 ? "failed" : totalSent < sendList.length ? "partial" : "sent",
    total_sent:   totalSent,
    refunded_ngn: refund,
    error:        totalSent < sendList.length ? (lastError || null) : null,
    sent_at:      now(),
  }).eq("id", pending.id);

  if (totalSent === 0) return;

  const { data: campaign, error: campErr } = await admin.from("campaigns").insert({
    user_id:          userId,
    name:             pending.campaign_name || (pending.is_personalised ? "Personalised SMS (OPay)" : "Bulk SMS (OPay)"),
    type:             "sms",
    status:           "sent",
    message:          pending.is_personalised ? "[Personalised]" : sendList[0].message,
    sender_id:        pending.sender_id,
    total_recipients: sendList.length,
    total_sent:       totalSent,
    total_delivered:  0,
    total_failed:     sendList.length - totalSent,
    cost:             actualCost,
    sent_at:          now(),
    updated_at:       now(),
  }).select().single();
  if (campErr) console.error("Campaign insert error:", campErr.message);

  const { error: msgErr } = await admin.from("messages").insert(sentRecords.map(rec => ({
    user_id:      userId,
    campaign_id:  campaign?.id ?? null,
    type:         "sms",
    recipient:    rec.recipient,
    provider_ref: rec.provider_ref,
    status:       "sent",
    cost:         rec.parts * RATE_PER_UNIT,
    sent_at:      now(),
  })));
  if (msgErr) console.error("Messages insert error:", msgErr.message);

  const { data: prof } = await admin.from("profiles").select("sms_used").eq("id", userId).single();
  if (prof) await admin.from("profiles").update({ sms_used: (prof.sms_used ?? 0) + totalSent }).eq("id", userId);
}
