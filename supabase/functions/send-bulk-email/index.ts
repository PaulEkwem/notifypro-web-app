// @ts-nocheck
// NotifyPro — send-bulk-email Edge Function
// Sends personalised bulk email via Amazon SES v2 (SendBulkEmail + inline template),
// deducts the wallet atomically, refunds what SES rejects, and logs to campaigns/messages.

import { createClient } from "npm:@supabase/supabase-js@2";
import { AwsClient } from "npm:aws4fetch";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const RATE_PER_EMAIL = 0.50;     // ₦0.50 per email
const BATCH_SIZE     = 50;       // SES SendBulkEmail max entries per call
const MAX_RECIPIENTS = 10_000;   // keeps one call well inside the edge function time limit
const MAX_HTML_BYTES = 500_000;
const MAX_SUBJECT    = 200;

// Accept both naming schemes (current function vs SES-IMPLEMENTATION-PLAN.md).
const env = (...names) => names.map((n) => Deno.env.get(n)).find((v) => v) || "";
const SES_REGION   = env("AWS_SES_REGION", "AWS_REGION") || "eu-west-1";
const SES_BASE     = `https://email.${SES_REGION}.amazonaws.com`;
const FROM_ADDRESS = env("AWS_SES_FROM_ADDRESS") || "noreply@notifypro.ng";
const CONFIG_SET   = env("AWS_SES_CONFIG_SET");

const EMAIL_RE = /^[^\s@<>(),;:"\[\]]+@[^\s@<>(),;:"\[\]]+\.[^\s@<>(),;:"\[\]]+$/;

const toCost = (n) => Math.round(n * RATE_PER_EMAIL * 100) / 100;

// Strip characters that would break a "Name <addr>" header.
function cleanFromName(name) {
  return String(name || "").replace(/[\r\n"<>\\]/g, "").trim().slice(0, 64);
}

// Template data values must be strings; keys must be safe Handlebars identifiers.
function cleanData(data) {
  const out = {};
  if (data && typeof data === "object") {
    for (const [k, v] of Object.entries(data)) {
      const key = String(k).trim();
      if (!/^[A-Za-z0-9_\-]{1,64}$/.test(key)) continue;
      out[key] = v == null ? "" : String(v).slice(0, 2000);
    }
  }
  return out;
}

// Find every {{tag}} used in the content so each recipient gets a value for it
// (SES fails to render a message when a referenced variable is missing).
function templateTags(...parts) {
  const tags = new Set();
  for (const p of parts) {
    for (const m of String(p || "").matchAll(/\{\{\{?\s*([A-Za-z0-9_\-]+)\s*\}?\}\}/g)) {
      if (!m[1].startsWith("ses:")) tags.add(m[1]);
    }
  }
  return [...tags];
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    // ── Auth ──────────────────────────────────────────────────────
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Unauthorized" }, 401);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL"),
      Deno.env.get("SUPABASE_ANON_KEY"),
      { global: { headers: { Authorization: authHeader } } }
    );
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return json({ error: "Unauthorized" }, 401);

    // ── Parse & validate body ─────────────────────────────────────
    let body;
    try { body = await req.json(); } catch { return json({ error: "Invalid JSON body" }, 400); }

    const { recipients, subject, htmlBody, textBody, campaignName, fromName, replyTo } = body || {};

    if (!Array.isArray(recipients) || recipients.length === 0) {
      return json({ error: "Add at least one recipient." }, 400);
    }
    if (!subject || typeof subject !== "string" || !subject.trim()) {
      return json({ error: "Subject is required." }, 400);
    }
    if (subject.length > MAX_SUBJECT) {
      return json({ error: `Subject is too long. Max ${MAX_SUBJECT} characters.` }, 400);
    }
    if (!htmlBody || typeof htmlBody !== "string" || !htmlBody.trim()) {
      return json({ error: "Email body is required." }, 400);
    }
    if (new TextEncoder().encode(htmlBody).length > MAX_HTML_BYTES) {
      return json({ error: "Email body is too large." }, 400);
    }
    if (replyTo && !EMAIL_RE.test(String(replyTo).trim())) {
      return json({ error: "Reply-To is not a valid email address." }, 400);
    }

    // Recipients may be plain strings or { email, data } objects. Dedupe by email.
    const seen = new Set();
    const list = [];
    const invalid = [];
    for (const r of recipients) {
      const email = String(typeof r === "string" ? r : r?.email || "").trim();
      if (!EMAIL_RE.test(email)) { invalid.push(email || "(blank)"); continue; }
      const key = email.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ email, data: cleanData(typeof r === "string" ? {} : r.data) });
    }
    if (invalid.length > 0) {
      return json({
        error: `Invalid email addresses: ${invalid.slice(0, 5).join(", ")}${invalid.length > 5 ? ` (+${invalid.length - 5} more)` : ""}`,
      }, 400);
    }
    if (list.length > MAX_RECIPIENTS) {
      return json({ error: `Too many recipients. Max ${MAX_RECIPIENTS.toLocaleString()} per campaign.` }, 400);
    }

    const accessKeyId     = env("AWS_SES_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID");
    const secretAccessKey = env("AWS_SES_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY");
    if (!accessKeyId || !secretAccessKey) {
      return json({ error: "Email service not configured. Contact support." }, 503);
    }

    const admin = createClient(
      Deno.env.get("SUPABASE_URL"),
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")
    );

    // ── Atomic wallet deduction (same RPC as send-bulk-sms) ───────
    const cost = toCost(list.length);
    const { data: deduct, error: deductErr } = await admin.rpc("deduct_wallet_atomic", {
      p_user_id: user.id,
      p_amount:  cost,
    });
    if (deductErr) {
      console.error("Wallet deduction RPC error:", deductErr.message);
      return json({ error: "Could not process wallet deduction. Please try again." }, 500);
    }
    if (!deduct?.success) return json({ error: deduct?.error || "Insufficient balance." }, 400);

    // ── Campaign row (status 'sending' until SES calls finish) ────
    const safeName = String(campaignName || "Email Campaign").trim().slice(0, 255) || "Email Campaign";
    const safeFrom = cleanFromName(fromName);
    const { data: campaign, error: campErr } = await admin.from("campaigns").insert({
      user_id:          user.id,
      name:             safeName,
      type:             "email",
      status:           "sending",
      sender_id:        safeFrom || null,
      subject:          subject.trim(),
      message:          htmlBody,
      total_recipients: list.length,
    }).select("id").single();
    if (campErr) console.error("Campaign insert error:", campErr.message);

    // ── Send via SES in batches of 50 ─────────────────────────────
    const aws = new AwsClient({ accessKeyId, secretAccessKey, region: SES_REGION, service: "ses" });
    const fromHeader = safeFrom ? `"${safeFrom}" <${FROM_ADDRESS}>` : `NotifyPro <${FROM_ADDRESS}>`;
    const tags = templateTags(subject, htmlBody, textBody);

    const results = []; // { email, status, messageId, error }
    let lastError = "";

    for (let i = 0; i < list.length; i += BATCH_SIZE) {
      const batch = list.slice(i, i + BATCH_SIZE);

      const payload = {
        FromEmailAddress: fromHeader,
        ...(replyTo ? { ReplyToAddresses: [String(replyTo).trim()] } : {}),
        ...(CONFIG_SET ? { ConfigurationSetName: CONFIG_SET } : {}),
        DefaultContent: {
          Template: {
            TemplateContent: { Subject: subject.trim(), Html: htmlBody, Text: textBody || "" },
            TemplateData: "{}",
          },
        },
        BulkEmailEntries: batch.map((r) => {
          const data = {};
          for (const t of tags) data[t] = r.data[t] ?? "";
          return {
            Destination: { ToAddresses: [r.email] },
            ReplacementEmailContent: {
              ReplacementTemplate: { ReplacementTemplateData: JSON.stringify(data) },
            },
          };
        }),
      };

      let res, out;
      try {
        res = await aws.fetch(`${SES_BASE}/v2/email/outbound-bulk-emails`, {
          method:  "POST",
          headers: { "Content-Type": "application/json" },
          body:    JSON.stringify(payload),
        });
        out = await res.json().catch(() => ({}));
      } catch (e) {
        res = { ok: false };
        out = { message: e.message };
      }

      if (!res.ok) {
        lastError = out?.message || out?.Message || "SES request failed";
        console.error("SES batch error:", JSON.stringify(out));
        for (const r of batch) results.push({ email: r.email, status: "failed", error: lastError });
        continue;
      }

      // SES returns one result per entry, in order.
      const entryResults = out?.BulkEmailEntryResults || [];
      batch.forEach((r, idx) => {
        const er = entryResults[idx] || {};
        if (er.Status === "SUCCESS") {
          results.push({ email: r.email, status: "sent", messageId: er.MessageId || null });
        } else {
          lastError = er.Error || er.Status || "Rejected by SES";
          results.push({ email: r.email, status: "failed", error: er.Status || "REJECTED" });
        }
      });
    }

    const sent   = results.filter((r) => r.status === "sent").length;
    const failed = results.length - sent;
    const actualCost = toCost(sent);
    const refund = Math.round((cost - actualCost) * 100) / 100;
    if (refund > 0) {
      const { error: refundErr } = await admin.rpc("credit_wallet_atomic", { p_user_id: user.id, p_amount: refund });
      if (refundErr) console.error("Refund RPC error:", refundErr.message);
    }

    // ── DB writes ─────────────────────────────────────────────────
    const now = new Date().toISOString();
    if (campaign?.id) {
      const { error } = await admin.from("campaigns").update({
        status:       sent > 0 ? "sent" : "failed",
        total_sent:   sent,
        total_failed: failed,
        cost:         actualCost,
        sent_at:      now,
      }).eq("id", campaign.id);
      if (error) console.error("Campaign update error:", error.message);
    }

    for (let i = 0; i < results.length; i += 1000) {
      const { error } = await admin.from("messages").insert(
        results.slice(i, i + 1000).map((r) => ({
          user_id:      user.id,
          campaign_id:  campaign?.id ?? null,
          type:         "email",
          recipient:    r.email,
          status:       r.status,
          provider_ref: r.messageId ?? null,
          error_code:   r.error ? String(r.error).slice(0, 255) : null,
          cost:         r.status === "sent" ? RATE_PER_EMAIL : 0,
          sent_at:      r.status === "sent" ? now : null,
        }))
      );
      if (error) console.error("Messages insert error:", error.message);
    }

    if (sent === 0) {
      return json({
        error: `No emails were sent (${lastError}). Your wallet was refunded. Check SES domain verification and sandbox status.`,
        campaign_id: campaign?.id ?? null,
      }, 502);
    }

    return json({ success: true, sent, failed, cost: actualCost, campaign_id: campaign?.id ?? null });

  } catch (err) {
    console.error("send-bulk-email error:", err?.message, err?.stack);
    return json({ error: "An unexpected error occurred. Please try again." }, 500);
  }
});

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}
