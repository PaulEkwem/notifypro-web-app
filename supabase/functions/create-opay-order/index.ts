// @ts-nocheck
// NotifyPro — create-opay-order Edge Function
//
// Pay-per-send with OPay. Called by send.html when the customer picks
// "Pay with OPay". Takes the same body as send-bulk-sms, works out the
// price on the server (plus the same VAT and fee as a Monnify top-up), saves a pending_sends row and returns the OPay
// checkout URL. opay-webhook sends the SMS once OPay confirms payment.
//
// Supabase secrets: OPAY_MERCHANT_ID, OPAY_PUBLIC_KEY, OPAY_SECRET_KEY,
// OPAY_IS_TEST, and SITE_URL (e.g. https://notifypro.ng, used for the
// return link after checkout).

import { createClient } from "npm:@supabase/supabase-js@2";
import { buildSendList, calcCharges } from "../_shared/sms.ts";
import { createCashierOrder } from "../_shared/opay.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  try {
    // ── Auth ──
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL"),
      Deno.env.get("SUPABASE_ANON_KEY"),
      { global: { headers: { Authorization: req.headers.get("Authorization") } } }
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return json({ error: "Unauthorized" }, 401);

    // ── Config ──
    const siteUrl = (Deno.env.get("SITE_URL") || "").replace(/\/+$/, "");
    if (!Deno.env.get("OPAY_PUBLIC_KEY") || !Deno.env.get("OPAY_MERCHANT_ID") ||
        !Deno.env.get("OPAY_SECRET_KEY") || !siteUrl) {
      return json({ error: "OPay is not configured yet. Please use card or transfer." }, 503);
    }

    // ── Validate the send and price it server-side ──
    let body;
    try { body = await req.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }

    const built = buildSendList(body);
    if (built.error) return json({ error: built.error }, 400);
    const { sendList, isPersonalised, totalUnits, cost, senderId, campaignName } = built;
    const { vat, fee, total: charged } = calcCharges(cost);

    const admin = createClient(
      Deno.env.get("SUPABASE_URL"),
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")
    );

    const reference = "NFYOPAY" + crypto.randomUUID().replace(/-/g, "").slice(0, 24).toUpperCase();

    const { error: insertErr } = await admin.from("pending_sends").insert({
      user_id:         user.id,
      opay_ref:        reference,
      send_list:       sendList,
      is_personalised: isPersonalised,
      campaign_name:   campaignName,
      sender_id:       senderId,
      total_units:     totalUnits,
      cost_ngn:        cost,
      vat_ngn:         vat,
      fee_ngn:         fee,
      charged_ngn:     charged,
      status:          "pending",
    });
    if (insertErr) {
      console.error("pending_sends insert error:", insertErr.message);
      return json({ error: "Could not create payment order. Please try again." }, 500);
    }

    // ── OPay cashier ──
    const opayData = await createCashierOrder({
      country:   "NG",
      reference,
      amount:    { total: charged * 100, currency: "NGN" },   // kobo; SMS cost + VAT + fee
      returnUrl: `${siteUrl}/send?payment=opay&ref=${reference}`,
      cancelUrl: `${siteUrl}/send?payment=opay&ref=${reference}&cancelled=1`,
      callbackUrl: `${Deno.env.get("SUPABASE_URL")}/functions/v1/opay-webhook`,
      customerVisitSource: "BROWSER",
      evokeOpay: false,
      expireAt:  30,   // minutes
      product: {
        name:        "NotifyPro SMS",
        description: `${sendList.length} recipient${sendList.length !== 1 ? "s" : ""}, ${totalUnits} SMS unit${totalUnits !== 1 ? "s" : ""}`,
      },
      userInfo: { userId: user.id, userEmail: user.email },
    });

    const cashierUrl = opayData?.data?.cashierUrl;
    if (opayData?.code !== "00000" || !cashierUrl) {
      console.error("OPay cashier/create failed:", JSON.stringify(opayData));
      await admin.from("pending_sends").delete().eq("opay_ref", reference).eq("status", "pending");
      return json({ error: opayData?.message || "Could not start OPay checkout. Please try again." }, 502);
    }

    if (opayData.data.orderNo) {
      await admin.from("pending_sends").update({ opay_order_no: opayData.data.orderNo }).eq("opay_ref", reference);
    }

    return json({ success: true, cashierUrl, reference, cost, vat, fee, charged, units: totalUnits });

  } catch (err) {
    console.error("create-opay-order error:", err);
    return json({ error: "An unexpected error occurred. Please try again." }, 500);
  }
});

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}
