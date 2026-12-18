// @ts-nocheck
// NotifyPro — shared OPay helpers (cashier create, status query, callback signature)
//
// Supabase secrets:
//   OPAY_MERCHANT_ID  — your OPay merchant ID
//   OPAY_PUBLIC_KEY   — public key, used as Bearer token for cashier/create
//   OPAY_SECRET_KEY   — secret (private) key, signs status queries and verifies callbacks
//   OPAY_IS_TEST      — "false" for live; anything else uses the sandbox

import { hmac } from "npm:@noble/hashes@1.4.0/hmac";
import { sha3_512 } from "npm:@noble/hashes@1.4.0/sha3";
import { bytesToHex } from "npm:@noble/hashes@1.4.0/utils";

export const OPAY_BASE = () =>
  Deno.env.get("OPAY_IS_TEST") === "false"
    ? "https://api.opaycheckout.com"
    : "https://sandboxapi.opaycheckout.com";

// ── JSON with keys sorted recursively (OPay signs this form) ──
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.keys(value).sort().reduce((acc, k) => {
      acc[k] = sortKeys(value[k]);
      return acc;
    }, {});
  }
  return value;
}

async function hmacSha512Hex(message: string, key: string): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw", enc.encode(key), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
}

// Constant-time compare of two hex strings
function safeEqualHex(a: string, b: string): boolean {
  a = (a || "").toLowerCase();
  b = (b || "").toLowerCase();
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ── Callback signature ──
// https://doc.opaycheckout.com/callback-signature.html
// HMAC-SHA3-512 over a fixed-format string built from payload fields,
// keyed with the secret key, compared with the body's top-level `sha512`.
export function verifyCallbackSignature(body, secretKey: string): boolean {
  const p = body?.payload;
  if (!p || typeof body.sha512 !== "string") return false;

  const s = (v) => (v === undefined || v === null ? "" : String(v));
  const signing =
    `{Amount:"${s(p.amount)}",Currency:"${s(p.currency)}",Reference:"${s(p.reference)}",` +
    `Refunded:${p.refunded ? "t" : "f"},Status:"${s(p.status)}",Timestamp:"${s(p.timestamp)}",` +
    `Token:"${s(p.token)}",TransactionID:"${s(p.transactionId)}"}`;

  const expected = bytesToHex(hmac(sha3_512, new TextEncoder().encode(secretKey), new TextEncoder().encode(signing)));
  return safeEqualHex(expected, body.sha512);
}

// ── Cashier create ──
// https://doc.opaycheckout.com/cashier-create.html — Bearer = public key
export async function createCashierOrder(payload) {
  const res = await fetch(`${OPAY_BASE()}/api/v1/international/cashier/create`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${Deno.env.get("OPAY_PUBLIC_KEY")}`,
      "MerchantId":    Deno.env.get("OPAY_MERCHANT_ID"),
      "Content-Type":  "application/json",
    },
    body: JSON.stringify(payload),
  });
  return await res.json();
}

// ── Status query ──
// https://doc.opaycheckout.com/query-payment-status.html
// Bearer = HMAC-SHA512(sorted JSON body, secret key)
export async function queryCashierStatus(reference: string) {
  const body = JSON.stringify(sortKeys({ country: "NG", reference }));
  const signature = await hmacSha512Hex(body, Deno.env.get("OPAY_SECRET_KEY"));
  const res = await fetch(`${OPAY_BASE()}/api/v1/international/cashier/status`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${signature}`,
      "MerchantId":    Deno.env.get("OPAY_MERCHANT_ID"),
      "Content-Type":  "application/json",
    },
    body,
  });
  return await res.json();
}
