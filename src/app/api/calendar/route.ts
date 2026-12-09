import { createHash } from "node:crypto";
import { hubContext, HttpError } from "../hubContext";
import { shiftDate, validDate } from "../../calendarDates";
import { calendarId, showroomCalendar, type CalendarEvent } from "./google";

const GENEVA = "17b37a5d-1774-46fe-ae3a-b3ce76671e02";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const calendarAccess = {
  signIn: "Sign in to view the showroom calendar.",
  storage: "Calendar storage is not configured.",
  forbidden: "An active Hub account is required to view the calendar.",
};
const requestFields = "id,employee_id,start_date,end_date,use_pto,day_portion,reason,status,charged_days,pending_date_edit,created_at,decision_at";

export const maxDuration = 60;

function respond(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

function fail(error: unknown) {
  if (error instanceof HttpError) return respond({ error: error.message }, error.status);
  return respond({ error: "The Hub could not load or save time off. Refresh and try again." }, 500);
}

function visibleEvent(event: CalendarEvent) {
  const { id, start = {}, end = {} } = event;
  const summary = ["private", "confidential"].includes(event.visibility) ? "Private event" : event.summary || "Untitled event";
  return { id, summary, start, end };
}

function checkedRange(start: unknown, end: unknown) {
  if (!validDate(start) || !validDate(end) || end < start || end > shiftDate(start, 365)) {
    throw new HttpError("Enter a valid date range of up to 366 days.");
  }
  return { start, end };
}

export async function GET(request: Request) {
  try {
    const { admin, user } = await hubContext(request, calendarAccess);
    const manager = user.id === GENEVA;
    const url = new URL(request.url);
    const { start, end } = checkedRange(url.searchParams.get("start"), url.searchParams.get("end"));
    async function loadRequests() {
      const all = [];
      const size = 500;
      for (let offset = 0; ; offset += size) {
        const query = admin.from("hub_time_off").select(requestFields)
          .order("created_at", { ascending: false }).order("id")
          .range(offset, offset + size - 1);
        const { data, error } = await (manager ? query : query.eq("employee_id", user.id));
        if (error) throw new Error("Request lookup failed");
        all.push(...data);
        if (data.length < size) return all;
      }
    }
    const allowances = admin.from("hub_pto_allowances").select("employee_id,days");
    const [rows, balances, blackouts, employees, calendar] = await Promise.all([
      loadRequests(),
      manager ? allowances : allowances.eq("employee_id", user.id),
      admin.from("hub_calendar_blackouts").select("id,start_date,end_date,label").order("start_date"),
      manager ? admin.from("profiles").select("id,display_name,active").order("display_name") : null,
      showroomCalendar().then(connection => connection.events(start, shiftDate(end, 1)))
        .then(events => ({ events: events.map(visibleEvent), warning: "" }))
        .catch(() => ({ events: [], warning: "The showroom Google Calendar is unavailable. Time-off requests can still be submitted." })),
    ]);
    if (balances.error || blackouts.error || employees?.error) throw new Error("Calendar storage failed");
    return respond({
      requests: rows, allowances: balances.data, blackouts: blackouts.data,
      employees: employees?.data ?? [], manager, ...calendar,
    });
  } catch (error) {
    return fail(error);
  }
}

export async function POST(request: Request) {
  try {
    const { admin, user } = await hubContext(request, calendarAccess);
    const body = await request.json().catch(() => null);
    const action = body?.action;
    const args: Record<string, unknown> = {};
    if (!["submit", "withdraw", "decline", "approve", "reverse", "retry", "allowance", "blackout_add", "blackout_edit", "blackout_remove", "edit_dates"].includes(action)) {
      throw new HttpError("Invalid calendar action.");
    }
    if (!["submit", "withdraw"].includes(action) && user.id !== GENEVA) {
      throw new HttpError("Only Geneva can manage time off.", 403);
    }
    if (["submit", "blackout_add", "blackout_edit", "edit_dates"].includes(action)) {
      const { start, end } = checkedRange(body.start_date, body.end_date);
      args.start_date = start;
      args.end_date = end;
    }
    if (!["submit", "blackout_add", "allowance"].includes(action)) {
      if (typeof body.id !== "string" || !uuid.test(body.id)) throw new HttpError("Invalid calendar record.");
      args.id = body.id;
    }
    if (action === "submit") {
      const portion = body.day_portion ?? "full";
      if (!["full", "am", "pm"].includes(portion) || (portion !== "full" && args.start_date !== args.end_date)) {
        throw new HttpError("Choose a single date for a half-day request.");
      }
      args.day_portion = portion;
      if (typeof body.use_pto !== "boolean" || typeof body.reason !== "string" ||
        !body.reason.trim() || body.reason.length > 1000) {
        throw new HttpError("Choose whether to use PTO and enter a reason of up to 1,000 characters.");
      }
      if (body.use_pto && portion !== "full") {
        throw new HttpError("Paid PTO is available for full days only. Half-day requests must be unpaid.");
      }
      args.use_pto = body.use_pto;
      args.reason = body.reason;
    } else if (["blackout_add", "blackout_edit"].includes(action)) {
      if (typeof body.label !== "string" || !body.label.trim() || body.label.length > 120) {
        throw new HttpError("Enter a blackout label of up to 120 characters.");
      }
      args.label = body.label;
    } else if (action === "allowance") {
      if (typeof body.employee_id !== "string" || !uuid.test(body.employee_id) ||
        typeof body.days !== "number" || !Number.isInteger(body.days * 2) || body.days < 0 || body.days > 365) {
        throw new HttpError("Select an employee and enter PTO days from 0 to 365 in half-day increments.");
      }
      args.employee_id = body.employee_id;
      args.days = body.days;
    }

    async function mutate(operation: string, values: Record<string, unknown>) {
      const { data, error } = await admin.rpc("hub_calendar_action", { actor: user.id, action: operation, args: values });
      if (error?.code === "P0001") throw new HttpError(error.message, 409);
      if (error) throw new Error("Calendar action failed");
      return data;
    }

    let connection: Awaited<ReturnType<typeof showroomCalendar>>;
    if (action === "approve" || action === "edit_dates") {
      const { data: item, error } = await admin.from("hub_time_off").select("start_date,end_date,status,calendar_id,pending_date_edit")
        .eq("id", body.id).maybeSingle();
      if (error) throw new Error("Request lookup failed");
      const editing = action === "edit_dates";
      if (item?.status !== (editing ? "approved" : "pending") || item.pending_date_edit) {
        throw new HttpError("This request is unavailable for that change. Refresh and try again.", 409);
      }
      const id = editing ? item.calendar_id : calendarId();
      const start = editing ? String(args.start_date) : item.start_date;
      const end = editing ? String(args.end_date) : item.end_date;
      args.original_start = item.start_date;
      args.original_end = item.end_date;
      let conflicts: CalendarEvent[];
      try {
        connection = await showroomCalendar(id);
        conflicts = (await connection.events(start, shiftDate(end, 1))).filter(event =>
          !editing || event.id !== "hubpto" + body.id.replace(/-/g, "")
        );
      } catch {
        throw new HttpError("Google Calendar could not be checked. This change is on hold until the calendar is available.", 503);
      }
      const conflictKey = createHash("sha256").update(JSON.stringify([action, body.id, id, start, end,
        conflicts.map(event => JSON.stringify(visibleEvent(event))).sort(),
      ])).digest("hex");
      if (conflicts.length && body.conflict_key !== conflictKey) {
        return respond({ conflicts: conflicts.map(visibleEvent), conflict_key: conflictKey }, 409);
      }
      args.calendar_id = id;
      args.seen_requests = conflicts.flatMap(event => event.extendedProperties?.private?.hubTimeOff ?? []);
    }

    const item = await mutate(action, args);
    if (["approve", "reverse", "retry", "edit_dates"].includes(action)) {
      const sync = { id: item.id, sync_until: item.sync_until };
      try {
        const calendar = connection ?? await showroomCalendar(item.calendar_id);
        if (item.pending_date_edit) {
          await calendar.updateDates(item.id, item.pending_date_edit.start_date, item.pending_date_edit.end_date);
        } else if (item.status === "approving") {
          const { data: employee, error } = await admin.from("profiles").select("display_name").eq("id", item.employee_id).single();
          if (error) throw new Error("Employee lookup failed");
          await calendar.add(item, employee.display_name || "Staff");
        } else {
          await calendar.remove(item.id);
        }
      } catch {
        await mutate("sync_failed", sync);
        return respond({ warning: "Google Calendar sync is pending. Use Retry calendar sync to finish this request." });
      }
      await mutate("sync_complete", sync);
    }

    return respond({ ok: true });
  } catch (error) {
    return fail(error);
  }
}
