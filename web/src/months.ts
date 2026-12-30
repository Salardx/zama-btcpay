// The checkout contract keeps a store's books by the month, and counts the months from the year 0:
// `year * 12 + month - 1`, in UTC.

export function monthOf(time: Date): number {
  return time.getUTCFullYear() * 12 + time.getUTCMonth();
}

/** "December 2026" */
export function monthName(month: number): string {
  return `${nameOf(month)} ${yearOf(month)}`;
}

/** "December 2026", "October to December 2026" or "December 2026 to January 2027" */
export function periodName(first: number, last: number): string {
  if (first === last) return monthName(first);
  return `${yearOf(first) === yearOf(last) ? nameOf(first) : monthName(first)} to ${monthName(last)}`;
}

/** "in December 2026" or "from October to December 2026" */
export function inPeriod(first: number, last: number): string {
  return `${first === last ? 'in' : 'from'} ${periodName(first, last)}`;
}

function nameOf(month: number): string {
  return new Date(Date.UTC(2000, month % 12)).toLocaleString('en', { month: 'long', timeZone: 'UTC' });
}

function yearOf(month: number): string {
  return String(Math.floor(month / 12));
}
