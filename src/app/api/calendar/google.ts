import { createSign } from "node:crypto";
import { shiftDate, showroomMidnight, SHOWROOM_TIME_ZONE } from "../../calendarDates";

export type CalendarEvent = {
  id: string;
  summary: string;
  start: { date?: string; dateTime?: string };
  end: { date?: string; dateTime?: string };
  status?: string;
  visibility?: string;
  extendedProperties?: { private?: { hubTimeOff?: string } };
};

export function calendarId() {
  return process.env.GOOGLE_SHOWROOM_CALENDAR_ID?.trim();
}

export async function showroomCalendar(id = calendarId()) {
  const config = process.env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON ||
    process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON;
  if (!id || !config) throw new Error("The showroom Google Calendar connection needs to be configured.");

  const account = JSON.parse(config);
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const tokenUrl = "https://oauth2.googleapis.com/token";
  const claims = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({
    iss: account.client_email, scope: "https://www.googleapis.com/auth/calendar.events",
    aud: tokenUrl, iat: now, exp: now + 3600,
  });
  const signature = createSign("RSA-SHA256").update(claims).sign(account.private_key, "base64url");
  const auth = await fetch(tokenUrl, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: claims + "." + signature }),
    signal: AbortSignal.timeout(8000),
  });
  const { access_token: token } = await auth.json();
  if (!auth.ok || !token) throw new Error("Google Calendar authorization failed.");

  const base = "https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(id) + "/events";
  function call(path: string, method = "GET", body?: unknown) {
    return fetch(base + path, {
      method, body: body ? JSON.stringify(body) : undefined, cache: "no-store",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(8000),
    });
  }

  return {
    async events(start: string, end: string) {
      const query = new URLSearchParams({
        timeMin: showroomMidnight(start), timeMax: showroomMidnight(end),
        timeZone: SHOWROOM_TIME_ZONE, singleEvents: "true", showDeleted: "false",
        orderBy: "startTime", maxResults: "2500",
      });
      const events: CalendarEvent[] = [];
      do {
        const response = await call("?" + query);
        if (!response.ok) throw new Error("Could not read the showroom Google Calendar.");
        const page = await response.json();
        events.push(...(page.items ?? []).filter((event: CalendarEvent) => event.status !== "cancelled"));
        if (!page.nextPageToken) break;
        query.set("pageToken", page.nextPageToken);
      } while (true);
      return events;
    },
    async add(request: { id: string; start_date: string; end_date: string; day_portion: string }, employee: string) {
      const eventId = "hubpto" + request.id.replace(/-/g, "");
      const portion = request.day_portion === "am" ? " (AM half-day)" :
        request.day_portion === "pm" ? " (PM half-day)" : "";
      const response = await call("", "POST", {
        id: eventId, summary: employee + " — Out of office" + portion,
        ...(portion && { transparency: "transparent" }),
        start: { date: request.start_date }, end: { date: shiftDate(request.end_date, 1) },
        extendedProperties: { private: { hubTimeOff: request.id } },
      });
      if (response.ok) return;
      if (response.status === 409) {
        const existing = await call("/" + eventId);
        if (existing.ok) {
          const event: CalendarEvent = await existing.json();
          if (event.status !== "cancelled" && event.extendedProperties?.private?.hubTimeOff === request.id) return;
        }
      }
      throw new Error("Could not add approved time off to Google Calendar.");
    },
    async updateDates(requestId: string, start: string, end: string) {
      const eventId = "hubpto" + requestId.replace(/-/g, "");
      const response = await call("/" + eventId, "PATCH", {
        start: { date: start }, end: { date: shiftDate(end, 1) },
      });
      if (!response.ok) throw new Error("Could not update the time-off event in Google Calendar.");
    },
    async remove(requestId: string) {
      const eventId = "hubpto" + requestId.replace(/-/g, "");
      const response = await call("/" + eventId, "DELETE");
      if (response.ok || response.status === 404 || response.status === 410) return;
      throw new Error("Could not remove the time-off event from Google Calendar.");
    },
  };
}
