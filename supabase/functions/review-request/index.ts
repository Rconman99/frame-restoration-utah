import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.105.4";
import { applySender } from "../_shared/twilio-sender.ts";
import { shouldSendCustomerAutoText, smsDeliveryEnabled } from "../_shared/lead-sms.ts";
import { readSmsSuppression, smsSendAllowed } from "../_shared/sms-suppression.ts";
import { REVIEW_URL, reviewUrlForCity } from "../_shared/review-destination.ts";

// TCPA / FCC 26-67 (2026-11-25): the review-ask text is business-initiated, so
// it needs the form's SMS consent, the market-wide SMS gate, the opt-out line,
// and a clean suppression lookup. Email review asks are unchanged.
export const REVIEW_STOP_LINE = "Reply STOP to opt out.";
export function reviewSmsBody(firstName: string, reviewUrl: string = REVIEW_URL): string {
  return `Hi ${firstName}! Thanks for choosing Frame Roofing Utah ⭐ Would you take 30 sec to leave us a review? It means a lot! ${reviewUrl} - Landon\n${REVIEW_STOP_LINE}`;
}

// review-request v2 (2026-05-16) — bugfix: filter on status='won' + job_completed_at,
// not status='completed' (which never gets set anywhere). The dashboard sets status='won'
// when a contract signs, and job_completed_at when the install is done — those are the
// two independent facts. The trigger to send a review request is: 3+ days post-install.

const SUPABASE_URL = "https://hdcflshhomzildwqlmwh.supabase.co";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

// Auth key lives in the REVIEW_REQUEST_KEY function secret, not in source.
// Transition: until that secret is set, the legacy shared key (read from the
// LEGACY_ROUTING_KEY secret, if present) is accepted so nothing breaks between
// deploy and secret setup. Once REVIEW_REQUEST_KEY is set, ONLY it is accepted.
// Callers should send it in the x-review-key header (kept out of URL logs);
// ?key= is still read for backward compatibility.
export function reviewKeyOk(req: Request, url: URL, env: (k: string) => string | undefined = (k) => Deno.env.get(k)): boolean {
  const provided = req.headers.get("x-review-key") || url.searchParams.get("key") || "";
  if (!provided) return false;
  const current = env("REVIEW_REQUEST_KEY") || "";
  if (current) return timingSafeEqual(provided, current);
  const legacy = env("LEGACY_ROUTING_KEY") || "";
  return legacy !== "" && timingSafeEqual(provided, legacy);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-review-key",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

async function getTwilioConfig(supabase: any) {
  const { data, error } = await supabase
    .from("app_config")
    .select("key, value")
    .in("key", ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER", "TWILIO_MESSAGING_SERVICE_SID"]);
  if (error || !data) return null;
  const config: Record<string, string> = {};
  for (const row of data) config[row.key] = row.value;
  return config;
}

async function sendTwilioSMS(config: Record<string, string>, to: string, body: string): Promise<boolean> {
  const accountSid = config.TWILIO_ACCOUNT_SID;
  const authToken = config.TWILIO_AUTH_TOKEN;
  const msgServiceSid = config.TWILIO_MESSAGING_SERVICE_SID;
  const fromNumber = config.TWILIO_PHONE_NUMBER;
  if (!accountSid || !authToken || (!msgServiceSid && !fromNumber)) return false;
  const params = new URLSearchParams();
  params.set("To", to);
  params.set("Body", body);
  // Sender is pinned centrally — see _shared/twilio-sender.ts. Never set From
  // in an else branch: the Messaging Service pool would pick the sender.
  applySender(params, { from: fromNumber, msgService: msgServiceSid });
  const resp = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Authorization": "Basic " + btoa(accountSid + ":" + authToken) }, body: params.toString() }
  );
  const result = await resp.json();
  if (result.sid) { console.log("Review SMS sent:", result.sid); return true; }
  console.error("Twilio rejected:", JSON.stringify(result));
  return false;
}

async function sendReviewEmail(to: string, name: string, reviewUrl: string = REVIEW_URL): Promise<boolean> {
  const firstName = (name || "there").split(" ")[0];
  try {
    const resp = await fetch("https://formspree.io/f/meeroaqa", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({
        email: to,
        _replyto: "landon@framerestorations.com",
        _subject: "How did we do? — Frame Restoration Utah",
        name: "Frame Restoration Utah",
        message: `Hi ${firstName},\n\nThank you for choosing Frame Restoration Utah! We hope you're happy with the work.\n\nWould you mind taking 30 seconds to leave us a quick review? It really helps other homeowners find us.\n\n${reviewUrl}\n\nThank you!\nLandon Yokers\nFrame Restoration Utah LLC\n(435) 292-8802`,
      }),
    });
    return resp.ok;
  } catch (e) { console.error("Review email error:", e); return false; }
}

function normalizePhone(p: string): string {
  let phone = (p || "").replace(/\D/g, "");
  if (phone.length === 10) phone = "+1" + phone;
  else if (phone.length === 11 && phone.startsWith("1")) phone = "+" + phone;
  else phone = "+" + phone;
  return phone;
}

async function sendOne(lead: any, twilioConfig: any, supabase: any) {
  const firstName = (lead.name || "there").split(" ")[0];
  let smsSent = false, emailSent = false;
  // Salt Lake Valley customers review the Salt Lake Valley profile.
  const reviewUrl = reviewUrlForCity(lead.city);
  const phone = lead.phone ? normalizePhone(lead.phone) : null;
  const consent = shouldSendCustomerAutoText(lead.sms_consent, phone);
  if (phone && twilioConfig && consent.send && smsDeliveryEnabled(Deno.env.get("UTAH_LEAD_SMS_ENABLED"))) {
    const suppression = await readSmsSuppression(supabase, phone);
    if (smsSendAllowed(suppression)) {
      smsSent = await sendTwilioSMS(twilioConfig, phone, reviewSmsBody(firstName, reviewUrl));
    } else {
      console.log("Review SMS skipped:", suppression.ok ? "opted_out" : suppression.error);
    }
  } else if (lead.phone) {
    console.log("Review SMS skipped:", consent.send ? "sms_disabled" : consent.reason);
  }
  if (lead.email) emailSent = await sendReviewEmail(lead.email, lead.name || "there", reviewUrl);
  return { smsSent, emailSent };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  const url = new URL(req.url);
  if (!reviewKeyOk(req, url)) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
  const dryRun = url.searchParams.get("dry_run") === "1";

  if (req.method === "POST") {
    try {
      const body = await req.json();
      const leadId = body.lead_id;
      if (!leadId) return new Response(JSON.stringify({ error: "lead_id required" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      const sendNow = body.send_now === true;
      const { data: lead, error: fetchErr } = await supabase.from("leads")
        .select("id, name, email, phone, city, sms_consent, review_requested_at, job_completed_at, status")
        .eq("id", leadId).single();
      if (fetchErr || !lead) return new Response(JSON.stringify({ error: fetchErr?.message || "Lead not found" }), { status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      if (!lead.job_completed_at) {
        await supabase.from("leads").update({ job_completed_at: new Date().toISOString() }).eq("id", leadId);
      }
      if (sendNow && !lead.review_requested_at) {
        const twilioConfig = await getTwilioConfig(supabase);
        const { smsSent, emailSent } = await sendOne(lead, twilioConfig, supabase);
        if (smsSent || emailSent) {
          await supabase.from("leads").update({ review_requested_at: new Date().toISOString() }).eq("id", leadId);
        }
        return new Response(JSON.stringify({ success: true, message: `Review request sent now.`, sms: smsSent, email: emailSent }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({ success: true, message: `Lead ${leadId} marked completed. Review auto-sends in 3 days.` }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
  }

  try {
    const threeDaysAgo = new Date(Date.now() - 3 * 86400000).toISOString();
    const { data: leads, error } = await supabase
      .from("leads")
      .select("id, name, email, phone, city, sms_consent")
      .eq("status", "won")
      .not("job_completed_at", "is", null)
      .is("review_requested_at", null)
      .lte("job_completed_at", threeDaysAgo);
    if (error) return new Response(JSON.stringify({ error: error.message }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    if (!leads || leads.length === 0) {
      return new Response(JSON.stringify({ success: true, message: "No review requests due.", sent: 0 }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
    // Dry run (scheduler preview): report how many are due, send nothing, write nothing.
    if (dryRun) {
      return new Response(JSON.stringify({ success: true, dry_run: true, due: leads.length, lead_ids: leads.map((l: any) => l.id) }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
    const twilioConfig = await getTwilioConfig(supabase);
    const results: any[] = [];
    for (const lead of leads) {
      // Idempotency: atomically claim the lead BEFORE sending. A concurrent run
      // (another scheduler, a manual call, a retry) sees review_requested_at set
      // and its claim returns no row, so a customer is never asked twice.
      const claimedAt = new Date().toISOString();
      const { data: claimed, error: claimErr } = await supabase.from("leads")
        .update({ review_requested_at: claimedAt })
        .eq("id", lead.id).is("review_requested_at", null)
        .select("id");
      if (claimErr || !claimed || claimed.length === 0) {
        results.push({ id: lead.id, skipped: "already_claimed" });
        continue;
      }
      const { smsSent, emailSent } = await sendOne(lead, twilioConfig, supabase);
      if (!smsSent && !emailSent) {
        // Nothing went out: release the claim so a later run can retry.
        await supabase.from("leads").update({ review_requested_at: null })
          .eq("id", lead.id).eq("review_requested_at", claimedAt);
      }
      results.push({ id: lead.id, sms: smsSent, email: emailSent });
    }
    return new Response(JSON.stringify({ success: true, message: `Processed ${results.length} due review request(s).`, results }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (err) {
    console.error("Review request error:", err);
    return new Response(JSON.stringify({ error: String(err) }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }
});
