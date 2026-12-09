"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { shiftDate, SHOWROOM_TIME_ZONE } from "./calendarDates";
import { dayPortionLabels, type DayPortion } from "./timeOff";
import styles from "./CalendarPanel.module.css";

type Event = {
  id: string; summary: string;
  start: { date?: string; dateTime?: string }; end: { date?: string; dateTime?: string };
};
type Blackout = { id: string; label: string; start_date: string; end_date: string };
type TimeOff = {
  id: string; employee_id: string; start_date: string; end_date: string;
  created_at: string; reason: string; use_pto: boolean; day_portion: DayPortion; status: string; charged_days: number; pending_date_edit?: { start_date: string; end_date: string; charged_days: number };
};
type RequestSort = "submitted" | "employee" | "time-off";
type CalendarData = {
  manager: boolean; events: Event[]; warning: string; blackouts: Blackout[]; requests: TimeOff[];
  employees: { id: string; display_name: string; active: boolean }[];
  allowances: { employee_id: string; days: number }[];
};

const dayFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
const dateTimeFormat = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium", timeStyle: "short", timeZone: SHOWROOM_TIME_ZONE,
});
const monthFormat = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const showroomDateFormat = new Intl.DateTimeFormat("en-CA", { timeZone: SHOWROOM_TIME_ZONE });
const showroomTimeFormat = new Intl.DateTimeFormat("en-US", { timeStyle: "short", timeZone: SHOWROOM_TIME_ZONE });
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const statusLabels = { approving: "Approval syncing", reversing: "Reversal syncing" };

function dateLabel(date: string) {
  return dayFormat.format(new Date(date + "T00:00:00Z"));
}

function dateRange(start: string, end: string) {
  return start === end ? dateLabel(start) : dateLabel(start) + " – " + dateLabel(end);
}

function eventRange(event: Event) {
  if (event.start.date && event.end.date) return dateRange(event.start.date, shiftDate(event.end.date, -1));
  if (event.start.dateTime && event.end.dateTime) {
    return dateTimeFormat.formatRange(new Date(event.start.dateTime), new Date(event.end.dateTime));
  }
  return "";
}

function shiftMonth(month: string, amount: number) {
  const date = new Date(month + "T00:00:00Z");
  date.setUTCMonth(date.getUTCMonth() + amount);
  return date.toISOString().slice(0, 10);
}

function MonthCalendar({ month, end, today, events, blackouts }: {
  month: string; end: string; today: string; events: Event[]; blackouts: Blackout[];
}) {
  const firstWeekday = new Date(month + "T00:00:00Z").getUTCDay();
  const weeks = Math.ceil((firstWeekday + Number(end.slice(-2))) / weekdays.length);
  const eventDates = events.flatMap(event => {
    if (event.start.date && event.end.date) {
      return [{ event, start: event.start.date, end: shiftDate(event.end.date, -1), time: "" }];
    }
    const start = new Date(event.start.dateTime ?? "");
    const end = new Date(event.end.dateTime ?? "");
    if (!Number.isFinite(start.valueOf()) || !Number.isFinite(end.valueOf()) || end < start) return [];
    return [{
      event,
      start: showroomDateFormat.format(start),
      end: showroomDateFormat.format(new Date(Math.max(start.valueOf(), end.valueOf() - 1))),
      time: showroomTimeFormat.format(start) + " – " + showroomTimeFormat.format(end),
    }];
  });

  return <div className={styles.monthScroll} tabIndex={0} role="region" aria-label="Monthly calendar">
    <table className={styles.monthGrid} aria-label={monthFormat.format(new Date(month + "T00:00:00Z"))}>
      <thead><tr>{weekdays.map(day => <th key={day} scope="col" title={day}>{day.slice(0, 3)}</th>)}</tr></thead>
      <tbody>
        {Array.from({ length: weeks }, (_, week) => <tr key={week}>
          {weekdays.map((weekday, index) => {
            const date = shiftDate(month, week * weekdays.length + index - firstWeekday);
            if (date < month || date > end) return <td key={weekday} className={styles.outsideDay} />;
            const closed = blackouts.filter(day => day.start_date <= date && day.end_date >= date);
            const scheduled = eventDates.filter(entry => entry.start <= date && entry.end >= date);
            return <td key={weekday}>
              <time dateTime={date} aria-current={date === today ? "date" : undefined}
                aria-label={dateLabel(date)} className={date === today ? styles.today : styles.dayNumber}>
                {Number(date.slice(-2))}
              </time>
              <ul className={styles.dayEvents}>
                {closed.map(day => <li key={day.id} className={styles.blackout}>Blackout · {day.label}</li>)}
                {scheduled.map(({ event, start, time }) =>
                  <li key={event.id} className={styles.event} title={eventRange(event)}>
                    {time && start === date && <span>{time} </span>}{event.summary}
                  </li>
                )}
              </ul>
            </td>;
          })}
        </tr>)}
      </tbody>
    </table>
  </div>;
}

function DateInputs({ defaultDate, endDate = defaultDate, singleDay = false }: { defaultDate: string; endDate?: string; singleDay?: boolean }) {
  return <>
    <label>{singleDay ? "Date" : "Start date"} <input name="start_date" type="date" defaultValue={defaultDate} required /></label>
    {!singleDay && <label>End date <input name="end_date" type="date" defaultValue={endDate} required /></label>}
  </>;
}

export default function CalendarPanel({ token, userId }: { token: string; userId: string }) {
  const [today] = useState(() => showroomDateFormat.format(new Date()));
  const [month, setMonth] = useState(today.slice(0, 7) + "-01");
  const [data, setData] = useState<CalendarData>();
  const [loadedMonth, setLoadedMonth] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<{ id: string; key: string; events: Event[]; action: string; fields: Record<string, unknown> }>();
  const [editingBlackout, setEditingBlackout] = useState<string>();
  const [editingRequest, setEditingRequest] = useState<string>();
  const [portion, setPortion] = useState<DayPortion>("full");
  const [requestSort, setRequestSort] = useState<RequestSort>("submitted");
  const [employee, setEmployee] = useState(userId);
  const end = shiftDate(shiftMonth(month, 1), -1);

  const load = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch("/api/calendar?start=" + month + "&end=" + end, {
      headers: { Authorization: "Bearer " + token }, signal,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    if (!signal?.aborted) {
      setData(result);
      setLoadedMonth(month);
    }
  }, [month, end, token]);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void load(controller.signal).catch(error => {
      if (!controller.signal.aborted) setError(error.message);
    });
    return () => controller.abort();
  }, [load]);

  async function act(action: string, fields: Record<string, unknown>, form?: HTMLFormElement) {
    setBusy(true);
    setError("");
    setNotice("");
    setConflict(undefined);
    try {
      const response = await fetch("/api/calendar", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...fields }),
      });
      const result = await response.json();
      if (result.conflicts) {
        setConflict({ id: String(fields.id), key: result.conflict_key, events: result.conflicts, action, fields });
        return;
      }
      if (!response.ok) throw new Error(result.error);
      form?.reset();
      if (action === "blackout_edit") setEditingBlackout(undefined);
      if (action === "edit_dates") setEditingRequest(undefined);
      if (action === "submit") setPortion("full");
      setNotice(result.warning || (action === "submit" ? "Time-off request submitted." : "Calendar changes saved."));
      await load();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save your changes.");
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>, action: string) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = Object.fromEntries(new FormData(form));
    if ((action === "submit" || action === "edit_dates") && !values.end_date) values.end_date = values.start_date;
    void act(action, {
      ...values,
      ...(action === "submit" && { use_pto: values.use_pto === "yes" }),
      ...(action === "allowance" && { days: Number(values.days) }),
    }, form);
  }

  function remaining(id: string) {
    const total = data?.allowances.find(allowance => allowance.employee_id === id)?.days ?? 0;
    const used = data?.requests.filter(request => request.employee_id === id &&
      ["approved", "approving", "reversing"].includes(request.status))
      .reduce((sum, request) => sum + Math.max(request.charged_days, request.pending_date_edit?.charged_days ?? 0), 0) ?? 0;
    return total - used;
  }

  const employeeNames = new Map(data?.employees.map(person => [person.id, person.display_name]));
  const employeeName = (id: string) => employeeNames.get(id) || "Employee";
  const requests = [...(data?.requests ?? [])];
  if (requestSort === "employee") {
    requests.sort((a, b) => employeeName(a.employee_id).localeCompare(employeeName(b.employee_id)));
  } else if (requestSort === "time-off") {
    requests.sort((a, b) => a.start_date.localeCompare(b.start_date) || a.end_date.localeCompare(b.end_date));
  }

  return <div className={styles.panel}>
    {error && <p role="alert" className={styles.alert}>{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!data ? (!error && <p>Loading showroom calendar…</p>) : <>
      {!data.manager && <section className={styles.card} aria-labelledby="my-pto-balance">
        <div className={styles.heading}>
          <h2 id="my-pto-balance">My PTO balance</h2>
          <strong>{remaining(userId)} days remaining</strong>
        </div>
      </section>}
      <section className={styles.card} aria-labelledby="showroom-calendar">
        <div className={styles.heading}>
          <h2 id="showroom-calendar">Showroom calendar</h2>
          <div className={styles.actions}>
            <button type="button" disabled={busy} onClick={() => setMonth(shiftMonth(month, -1))}>Previous month</button>
            <strong>{monthFormat.format(new Date(month + "T00:00:00Z"))}</strong>
            <button type="button" disabled={busy} onClick={() => setMonth(shiftMonth(month, 1))}>Next month</button>
          </div>
        </div>
        {loadedMonth !== month ?
          <p role="status">{error ? "Events could not be loaded." : "Loading events…"}</p> :
          data.warning && <p role="status">{data.warning}</p>}
        <MonthCalendar month={month} end={end} today={today} blackouts={data.blackouts}
          events={loadedMonth === month ? data.events : []} />
      </section>

      {data.manager && <section className={styles.card} aria-labelledby="showroom-blackouts">
        <h2 id="showroom-blackouts">Showroom blackout dates</h2>
        <p>These dates block time-off approvals for everyone, including requests without PTO.</p>
        <form onSubmit={event => submit(event, "blackout_add")}>
          <fieldset disabled={busy} className={styles.fields}>
            <DateInputs defaultDate={today} />
            <label>Blackout label <input name="label" maxLength={120} required /></label>
            <button type="submit">Add blackout</button>
          </fieldset>
        </form>
        <ul className={styles.entries}>{data.blackouts.map(day =>
          <li key={day.id}>
            <span>{day.label} · {dateRange(day.start_date, day.end_date)}</span>
            <button disabled={busy} onClick={() => setEditingBlackout(day.id)}>Edit blackout</button>
            <button disabled={busy} onClick={() => void act("blackout_remove", { id: day.id })}>Remove blackout</button>
            {editingBlackout === day.id && <form onSubmit={event => submit(event, "blackout_edit")}>
              <fieldset disabled={busy} className={styles.fields}>
                <input type="hidden" name="id" value={day.id} />
                <DateInputs defaultDate={day.start_date} endDate={day.end_date} />
                <label>Blackout label <input name="label" defaultValue={day.label} maxLength={120} required /></label>
                <button type="submit">Save blackout</button>
                <button type="button" onClick={() => setEditingBlackout(undefined)}>Cancel</button>
              </fieldset>
            </form>}
          </li>
        )}</ul>
      </section>}

      <section className={styles.card}>
        <h2>Request time off</h2>
        <form onSubmit={event => submit(event, "submit")}>
          <fieldset disabled={busy} className={styles.fields}>
            <DateInputs defaultDate={today} singleDay={portion !== "full"} />
            <label>Duration
              <select name="day_portion" value={portion} onChange={event => setPortion(event.target.value as DayPortion)}>
                {Object.entries(dayPortionLabels).map(([value, label]) =>
                  <option key={value} value={value}>{label}</option>
                )}
              </select>
            </label>
            {portion === "full" ? <label>Use PTO?
              <select name="use_pto" required defaultValue="">
                <option value="" disabled>Choose an option</option>
                <option value="yes">Yes, use PTO</option>
                <option value="no">No, time off without PTO</option>
              </select>
            </label> : <span>Unpaid half day</span>}
            <label className={styles.full}>Reason <textarea name="reason" maxLength={1000} required /></label>
            <p className={styles.full}>Paid PTO is available for full weekdays only. Only you and Geneva can see the reason.</p>
            <button type="submit">Submit request</button>
          </fieldset>
        </form>
      </section>

      {data.manager && <section className={styles.card}>
        <h2>Employee PTO balances</h2>
        <table className={styles.balances} aria-label="Employee PTO balances">
          <thead><tr><th scope="col">Employee</th><th scope="col">PTO days remaining</th></tr></thead>
          <tbody>
            {data.employees.filter(person => person.active).map(person =>
              <tr key={person.id}>
                <th scope="row">{employeeName(person.id)}</th>
                <td>{remaining(person.id)}</td>
              </tr>
            )}
          </tbody>
        </table>
        <h3>Edit PTO allowance</h3>
        <form onSubmit={event => submit(event, "allowance")}>
          <fieldset disabled={busy} className={styles.fields}>
            <label>Employee
              <select name="employee_id" value={employee} onChange={event => setEmployee(event.target.value)} required>
                {data.employees.filter(person => person.active).map(person =>
                  <option key={person.id} value={person.id}>{person.display_name}</option>
                )}
              </select>
            </label>
            <label>Total PTO days
              <input key={employee + ":" + data.allowances.find(row => row.employee_id === employee)?.days}
                type="number" name="days" min={0} max={365} step={0.5} required
                defaultValue={data.allowances.find(row => row.employee_id === employee)?.days ?? 0} />
            </label>
            <span>{remaining(employee)} days remaining</span>
            <button type="submit">Save PTO allowance</button>
          </fieldset>
        </form>
      </section>}

      <section className={styles.card}>
        <div className={styles.heading}>
          <h2>{data.manager ? "Time-off requests" : "My time-off requests"}</h2>
          <label className={styles.actions}>Sort by
            <select value={requestSort} onChange={event => setRequestSort(event.target.value as RequestSort)}>
              <option value="submitted">Submitted · Newest first</option>
              {data.manager && <option value="employee">Employee · A–Z</option>}
              <option value="time-off">Time-off date · Earliest first</option>
            </select>
          </label>
        </div>
        {!data.requests.length && <p>No requests yet.</p>}
        <ul className={styles.entries}>
          {requests.map(item => <li key={item.id} className={styles.request}>
            <strong>{data.manager && employeeName(item.employee_id) + " · "}
              {dateRange(item.start_date, item.end_date)}</strong>
            <div className={styles.details}>
              <span className={styles.status}>{statusLabels[item.status] || item.status}</span>
              <span>Submitted {dateLabel(showroomDateFormat.format(new Date(item.created_at)))}</span>
              <span>{dayPortionLabels[item.day_portion]}</span>
              <span>{item.use_pto ? (item.charged_days ? item.charged_days + (item.charged_days === 1 ? " PTO day" : " PTO days") : "Using PTO") : "Without PTO"}</span>
            </div>
            <p className={styles.reason}>{item.reason}</p>
            <div className={styles.actions}>
              {item.status === "pending" && item.employee_id === userId &&
                <button disabled={busy} onClick={() => void act("withdraw", { id: item.id })}>Withdraw</button>}
              {item.status === "pending" && data.manager && <>
                <button disabled={busy} onClick={() => void act("approve", { id: item.id })}>Review and approve</button>
                <button disabled={busy} onClick={() => void act("decline", { id: item.id })}>Decline</button>
              </>}
              {item.status === "approved" && !item.pending_date_edit && data.manager &&
                <button disabled={busy} onClick={() => { setEditingRequest(item.id); setConflict(undefined); }}>Edit dates</button>}
              {item.status === "approved" && !item.pending_date_edit && data.manager &&
                <button disabled={busy} onClick={() => {
                  if (window.confirm("Reverse this approval, remove the calendar event, and restore any PTO used?")) {
                    void act("reverse", { id: item.id });
                  }
                }}>Reverse approval</button>}
              {(["approving", "reversing"].includes(item.status) || item.pending_date_edit) && data.manager &&
                <button disabled={busy} onClick={() => void act("retry", { id: item.id })}>Retry calendar sync</button>}
            </div>
            {item.pending_date_edit && <p className={styles.reason}>
              Date change syncing · {dateRange(item.pending_date_edit.start_date, item.pending_date_edit.end_date)}
            </p>}
            {data.manager && editingRequest === item.id && !item.pending_date_edit && <form onSubmit={event => submit(event, "edit_dates")}>
              <fieldset disabled={busy} className={styles.fields}>
                <input type="hidden" name="id" value={item.id} />
                <DateInputs defaultDate={item.start_date} endDate={item.end_date} singleDay={item.day_portion !== "full"} />
                <button type="submit">Save dates</button>
                <button type="button" onClick={() => { setEditingRequest(undefined); setConflict(undefined); }}>Cancel</button>
              </fieldset>
            </form>}
            {conflict?.id === item.id && <div className={styles.alert} role="alert">
              <strong>Calendar conflict. Review these events before continuing.</strong>
              <ul>{conflict.events.map(event =>
                <li key={event.id}>{event.summary} · {eventRange(event)}</li>
              )}</ul>
              <div className={styles.actions}>
                <button disabled={busy} onClick={() => void act(conflict.action, { ...conflict.fields, conflict_key: conflict.key })}>{conflict.action === "edit_dates" ? "Save dates anyway" : "Approve anyway"}</button>
                <button disabled={busy} onClick={() => setConflict(undefined)}>Back</button>
              </div>
            </div>}
          </li>)}
        </ul>
      </section>
    </>}
  </div>;
}
