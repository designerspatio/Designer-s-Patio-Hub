export const SHOWROOM_TIME_ZONE = "America/Chicago";

export function shiftDate(date: string, days: number) {
  const value = new Date(date + "T00:00:00Z");
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function showroomMidnight(date: string) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: SHOWROOM_TIME_ZONE, timeZoneName: "longOffset",
  });
  // At 06:00 UTC Chicago uses the same offset as local midnight, including DST transitions.
  const offset = format.formatToParts(new Date(date + "T06:00:00Z"))
    .find(part => part.type === "timeZoneName")!.value.slice(3);
  return date + "T00:00:00" + offset;
}

export function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}
