// Shared by BirthdayField (native) and BirthdayField.web. Birthdays travel as
// "YYYY-MM-DD" strings, the database's date format, and are shown DD-MM-YYYY.

export const BIRTHDAY_MIN = "1900-01-01";

/** A Date's own calendar day (local time) as "YYYY-MM-DD". */
export function isoFromDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** "YYYY-MM-DD" → a local Date at midnight. */
export function dateFromIso(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

/** "1990-12-31" → "31-12-1990". */
export function showBirthday(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${d}-${m}-${y}`;
}

export function todayIso(): string {
  return isoFromDate(new Date());
}

/** Where the picker opens when no date is set yet: 1 January, 25 years ago. */
export function pickerStart(): Date {
  return new Date(new Date().getFullYear() - 25, 0, 1);
}

/** A date the database accepts: from 1900 up to today. */
export function isValidBirthday(iso: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) && iso >= BIRTHDAY_MIN && iso <= todayIso();
}
