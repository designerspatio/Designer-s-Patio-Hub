const { copyFileSync, cpSync, mkdirSync } = require("node:fs");
const { dirname, join } = require("node:path");

const pdfjs = dirname(require.resolve("pdfjs-dist/package.json"));
const output = join(__dirname, "../public/pdf-preview");
mkdirSync(output, { recursive: true });
copyFileSync(join(pdfjs, "build/pdf.worker.min.mjs"), join(output, "pdf.worker.min.mjs"));
for (const directory of ["cmaps", "standard_fonts", "wasm"]) {
  cpSync(join(pdfjs, directory), join(output, directory), { recursive: true });
}

async function checkCalendarSetup() {
  const credential = process.env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON;
  const id = process.env.GOOGLE_SHOWROOM_CALENDAR_ID?.trim();
  if (!credential || !id) {
    console.log("Calendar setup check: " + (!credential ? "credential missing" : "calendar ID missing"));
    return;
  }
  let step = "parse credential";
  try {
    const trimmed = credential.trim();
    let account;
    try {
      account = JSON.parse(trimmed);
    } catch {
      console.log("Calendar setup check: invalid JSON; opening brace " + trimmed.startsWith("{") +
        "; closing brace " + trimmed.endsWith("}") + "; starts with quote " + trimmed.startsWith('"') +
        "; outer whitespace " + (trimmed !== credential));
      return;
    }
    if (!account || typeof account !== "object" || !account.client_email || !account.private_key) {
      console.log("Calendar setup check: JSON is missing the required service account fields; type " + typeof account);
      return;
    }
    if (trimmed !== credential) console.log("Calendar setup check: trimming was necessary for this check.");
    const url = "https://oauth2.googleapis.com/token";
    const iat = Math.floor(Date.now() / 1000);
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const jwt = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({
      iss: account.client_email, scope: "https://www.googleapis.com/auth/calendar.events",
      aud: url, iat, exp: iat + 3600,
    });
    step = "sign credential";
    const signature = require("node:crypto").createSign("RSA-SHA256").update(jwt).sign(account.private_key, "base64url");
    step = "Google OAuth";
    const oauth = await fetch(url, { method: "POST", body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt + "." + signature,
    }), signal: AbortSignal.timeout(8000) });
    const token = await oauth.json();
    if (!oauth.ok) {
      const code = /^(invalid_grant|unauthorized_client|invalid_client|invalid_scope)$/.test(token.error) ? token.error : "other";
      console.log("Calendar setup check: Google OAuth HTTP " + oauth.status + " " + code);
      return;
    }
    step = "Google calendar";
    const result = await fetch("https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(id) +
      "/events?maxResults=1&fields=accessRole", {
      headers: { Authorization: "Bearer " + token.access_token }, signal: AbortSignal.timeout(8000),
    });
    const data = await result.json();
    const reason = data.error?.details?.find(detail => detail.reason)?.reason ?? data.error?.errors?.[0]?.reason;
    const known = /^(SERVICE_DISABLED|ACCESS_TOKEN_SCOPE_INSUFFICIENT|PERMISSION_DENIED|accessNotConfigured|forbidden|notFound|insufficientPermissions)$/.test(reason);
    const role = /^(reader|writer|owner|freeBusyReader)$/.test(data.accessRole) ? data.accessRole : "";
    const cloudProject = /^[a-z][a-z0-9-]{4,29}$/.test(account.project_id) ? account.project_id : "";
    const accountEmail = /^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(account.client_email) ? account.client_email : "";
    console.log("Calendar setup check: Google calendar HTTP " + result.status + " " + (known ? reason : role));
    if (!result.ok || !["writer", "owner"].includes(role)) {
      console.log("Calendar setup check: project " + cloudProject + "; account " + accountEmail);
    }
  } catch {
    console.log("Calendar setup check: failed at " + step);
  }
}
if (process.env.VERCEL_ENV === "production") void checkCalendarSetup();
