export type DayPortion = "full" | "am" | "pm";
export type WeeklyTimeOff = {
  id: string;
  employee_id: string;
  employee_name: string;
  day: string;
  day_portion: DayPortion;
  paid: boolean;
};

export const dayPortionLabels: Record<DayPortion, string> = {
  full: "Full day",
  am: "Half day (AM)",
  pm: "Half day (PM)",
};

export function timeOffPayLabel(paid: boolean) {
  return paid ? "Paid PTO" : "Unpaid time off";
}
