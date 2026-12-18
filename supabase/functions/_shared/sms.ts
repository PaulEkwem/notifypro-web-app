// @ts-nocheck
// NotifyPro — shared SMS helpers for the OPay pay-per-send flow.
// Validation and pricing mirror send-bulk-sms so both paths charge the same.

export const RATE_PER_UNIT  = 6;      // ₦6 per SMS unit
export const MAX_RECIPIENTS = 10_000;
export const MAX_MSG_CHARS  = 1_600;
export const MAX_SENDER_LEN = 11;

const GSM7_RE = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\x1BÆæßÉ !"#¤%&'()*+,\-.\/0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà]*$/;

export function calcSmsParts(text: string): number {
  const len = text.length;
  if (len === 0) return 1;
  if (GSM7_RE.test(text)) return len <= 160 ? 1 : Math.ceil(len / 153);
  return len <= 70 ? 1 : Math.ceil(len / 67);
}

export function isValidPhone(phone): boolean {
  const clean = String(phone).replace(/\s+/g, "");
  return /^\d{11,15}$/.test(clean) || /^\+\d{11,15}$/.test(clean);
}

// Takes the same body as send-bulk-sms:
//   bulk:         { recipients: string[], message: string }
//   personalised: { messages: [{ to, message }] }
// Returns { error } or { sendList, isPersonalised, totalUnits, cost, senderId, campaignName }.
export function buildSendList(body) {
  const { recipients, message, messages, campaignName, senderId } = body || {};

  const isPersonalised = Array.isArray(messages) && messages.length > 0;
  const isBulkUniform  = Array.isArray(recipients) && recipients.length > 0 &&
                         typeof message === "string" && message.trim().length > 0;

  if (!isPersonalised && !isBulkUniform) {
    return { error: "Provide either a 'messages' array (personalised) or 'recipients' + 'message' (bulk)" };
  }
  if (senderId && (typeof senderId !== "string" || senderId.length > MAX_SENDER_LEN || !/^[a-zA-Z0-9 ]+$/.test(senderId))) {
    return { error: `Sender ID must be alphanumeric and max ${MAX_SENDER_LEN} characters` };
  }
  if (campaignName && (typeof campaignName !== "string" || campaignName.length > 255)) {
    return { error: "Campaign name too long (max 255 chars)" };
  }

  let sendList: { to: string; message: string }[];

  if (isPersonalised) {
    if (messages.length > MAX_RECIPIENTS) return { error: `Max ${MAX_RECIPIENTS.toLocaleString()} recipients per send` };
    for (const item of messages) {
      if (!item?.to || !isValidPhone(item.to)) return { error: `Invalid phone number: ${item?.to}` };
      if (typeof item.message !== "string" || item.message.trim().length === 0) return { error: `Empty message for recipient: ${item.to}` };
      if (item.message.length > MAX_MSG_CHARS) return { error: `Message too long for recipient ${item.to}. Max ${MAX_MSG_CHARS} characters.` };
    }
    sendList = messages.map(m => ({ to: String(m.to).replace(/\s+/g, ""), message: String(m.message).trim() }));
  } else {
    if (recipients.length > MAX_RECIPIENTS) return { error: `Max ${MAX_RECIPIENTS.toLocaleString()} recipients per send` };
    if (message.length > MAX_MSG_CHARS) return { error: `Message too long. Max ${MAX_MSG_CHARS} characters.` };
    const invalid = recipients.filter(r => !isValidPhone(r));
    if (invalid.length > 0) {
      return { error: `Invalid phone numbers detected: ${invalid.slice(0, 5).join(", ")}${invalid.length > 5 ? ` (+${invalid.length - 5} more)` : ""}` };
    }
    const text = message.trim();
    sendList = recipients.map(r => ({ to: String(r).replace(/\s+/g, ""), message: text }));
  }

  const totalUnits = sendList.reduce((n, item) => n + calcSmsParts(item.message), 0);

  return {
    sendList,
    isPersonalised,
    totalUnits,
    cost: totalUnits * RATE_PER_UNIT,
    senderId: senderId ? senderId.trim() : null,
    campaignName: campaignName ? campaignName.slice(0, 255) : null,
  };
}

// Same VAT and processing fee the Monnify top-up adds (send.html calcTopupFees).
export function calcCharges(cost: number) {
  const vat = Math.round(cost * 0.075);
  const fee = Math.min(Math.round(cost * 0.015), 2000);
  return { vat, fee, total: cost + vat + fee };
}

// Sends via Termii. Returns { totalSent, sentRecords, lastError }.
export async function sendViaTermii(sendList, isPersonalised: boolean, from: string, apiKey: string) {
  let totalSent = 0;
  let lastError = "";
  const sentRecords: { recipient: string; provider_ref: string | null; parts: number }[] = [];

  if (isPersonalised) {
    const CONCURRENCY = 20;
    for (let i = 0; i < sendList.length; i += CONCURRENCY) {
      const chunk = sendList.slice(i, i + CONCURRENCY);
      const results = await Promise.allSettled(chunk.map(item =>
        fetch("https://api.ng.termii.com/api/sms/send", {
          method:  "POST",
          headers: { "Content-Type": "application/json" },
          body:    JSON.stringify({ api_key: apiKey, to: item.to, from, sms: item.message, type: "plain", channel: "generic" }),
        }).then(r => r.json().then(d => ({ ok: r.ok, data: d, item })))
      ));
      for (const res of results) {
        if (res.status === "fulfilled" && res.value.ok && res.value.data.code !== "error") {
          totalSent++;
          sentRecords.push({
            recipient:    res.value.item.to,
            provider_ref: res.value.data.message_id || res.value.data.messageId || null,
            parts:        calcSmsParts(res.value.item.message),
          });
        } else {
          const errData = res.status === "fulfilled" ? res.value.data : {};
          console.error("Termii send error:", JSON.stringify(errData));
          lastError = errData?.message || "Termii API error";
        }
      }
    }
  } else {
    const BATCH_SIZE = 100;
    const text  = sendList[0].message;
    const parts = calcSmsParts(text);
    for (let i = 0; i < sendList.length; i += BATCH_SIZE) {
      const phones = sendList.slice(i, i + BATCH_SIZE).map(b => b.to);
      const isBulk = phones.length > 1;
      try {
        const res = await fetch(
          isBulk ? "https://api.ng.termii.com/api/sms/send/bulk" : "https://api.ng.termii.com/api/sms/send",
          {
            method:  "POST",
            headers: { "Content-Type": "application/json" },
            body:    JSON.stringify({ api_key: apiKey, to: isBulk ? phones : phones[0], from, sms: text, type: "plain", channel: "generic" }),
          }
        );
        const data = await res.json();
        if (!res.ok || data.code === "error") {
          console.error("Termii batch error:", JSON.stringify(data));
          lastError = data.message || "Termii API error";
        } else {
          totalSent += phones.length;
          const ref = data.message_id || data.messageId || null;
          for (const p of phones) sentRecords.push({ recipient: p, provider_ref: ref, parts });
        }
      } catch (e) {
        console.error("Termii batch fetch error:", e);
        lastError = "Termii API unreachable";
      }
    }
  }

  return { totalSent, sentRecords, lastError };
}
