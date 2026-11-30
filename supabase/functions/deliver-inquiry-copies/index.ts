type Inquiry = {
  inquiry_id: string;
  name: string;
  email: string;
  phone: string | null;
  company: string | null;
  project_type: string | null;
  message: string;
  created_at: string;
};

const asEmail = /^[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
const uuid = /^[0-9a-f-]{36}$/i;

async function matchesSecret(actual: string, expected: string) {
  const digest = (value: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const [a, b] = await Promise.all([digest(actual), digest(expected)]);
  let difference = 0;
  const left = new Uint8Array(a), right = new Uint8Array(b);
  for (let i = 0; i < 32; i++) difference |= left[i] ^ right[i];
  return difference === 0;
}

function base64(text: string) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function buildMessage(inquiry: Inquiry, from: string, to: string) {
  const body = [
    "A new inquiry was submitted through the Fusion Verse Studios website.",
    "",
    `Name: ${inquiry.name}`,
    `Email: ${inquiry.email}`,
    `Mobile: ${inquiry.phone || "Not provided"}`,
    `Company / Brand: ${inquiry.company || "Not provided"}`,
    `Project type: ${inquiry.project_type || "Not provided"}`,
    `Submitted: ${inquiry.created_at}`,
    "",
    "Project description:",
    inquiry.message,
  ].join("\r\n");
  const headers = [
    `From: Fusion Verse Studios <${from}>`,
    `To: ${to}`,
    "Subject: New website enquiry | Fusion Verse Studios",
    `Message-ID: <inquiry-${inquiry.inquiry_id}@${from.split("@")[1]}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  if (asEmail.test(inquiry.email) && !/[\r\n]/.test(inquiry.email)) {
    headers.push(`Reply-To: ${inquiry.email}`);
  }
  const encodedBody = base64(body).match(/.{1,76}/g)?.join("\r\n") || "";
  return base64([...headers, "", encodedBody].join("\r\n"))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function configEmail(value: string | undefined): value is string {
  return !!value && asEmail.test(value) && !/[\r\n]/.test(value);
}

Deno.serve(async (request: Request) => {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const secret = Deno.env.get("INQUIRY_WORKER_SECRET");
  const supplied = request.headers.get("x-inquiry-worker-secret");
  if (!secret || secret.length < 32 || !supplied || !(await matchesSecret(supplied, secret))) {
    return new Response(null, { status: 401 });
  }
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const clientId = Deno.env.get("GMAIL_CLIENT_ID");
  const clientSecret = Deno.env.get("GMAIL_CLIENT_SECRET");
  const refreshToken = Deno.env.get("GMAIL_REFRESH_TOKEN");
  const from = Deno.env.get("GMAIL_SENDER_EMAIL");
  const to = Deno.env.get("INQUIRY_TO_EMAIL");
  if (!url || !serviceKey || !clientId || !clientSecret || !refreshToken || !configEmail(from) || !configEmail(to)) {
    console.error("Inquiry copy worker is not configured.");
    return new Response(null, { status: 503 });
  }

  const rpc = (name: string, body: Record<string, unknown> = {}) =>
    fetch(new URL(`/rest/v1/rpc/${name}`, url), {
      method: "POST",
      headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });

  try {
    // Refresh authorization before claiming anything. An expired connection won't lose jobs.
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret,
        refresh_token: refreshToken, grant_type: "refresh_token",
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!tokenResponse.ok) throw new Error("Gmail authorization failed.");
    const { access_token: accessToken } = await tokenResponse.json();
    if (typeof accessToken !== "string" || !accessToken) throw new Error("Gmail access token unavailable.");
    const claimResponse = await rpc("claim_inquiry_email_copies");
    if (!claimResponse.ok) throw new Error("Inquiry claim failed.");
    const inquiries: Inquiry[] = await claimResponse.json();
    const outcomes = await Promise.all(inquiries.map(async (inquiry) => {
      if (!uuid.test(inquiry.inquiry_id)) throw new Error("Invalid inquiry ID.");
      let outcome = "uncertain";
      const raw = buildMessage(inquiry, from, to);
      try {
        const delivery = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
          method: "POST",
          headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
          body: JSON.stringify({ raw }),
          signal: AbortSignal.timeout(12000),
        });
        if (delivery.ok) outcome = "sent";
        else if ([401, 429].includes(delivery.status)) outcome = "retry";
        else if (delivery.status === 403) {
          const body = await delivery.json().catch(() => null);
          const explicitlyLimited = body?.error?.errors?.some(
            ({ reason }: { reason: string }) => ["rateLimitExceeded", "userRateLimitExceeded"].includes(reason),
          );
          outcome = explicitlyLimited ? "retry" : "failed";
        }
        else if (delivery.status >= 400 && delivery.status < 500 && delivery.status !== 408) outcome = "failed";
        // A timeout or ambiguous provider response might mean accepted delivery. Don't duplicate.
      } catch {
        console.error("Gmail response was unconfirmed.");
      }
      const done = await rpc("finish_inquiry_email_copy", { p_id: inquiry.inquiry_id, p_outcome: outcome });
      if (!done.ok || !(await done.json())) throw new Error("Inquiry delivery status could not be recorded.");
      return outcome;
    }));
    return Response.json({
      claimed: outcomes.length,
      accepted_by_gmail: outcomes.filter((status) => status === "sent").length,
      needs_attention: outcomes.filter((status) => status !== "sent").length,
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Inquiry copy run failed.");
    return new Response(null, { status: 502 });
  }
});
