import { AcornError, validateCronExpression } from "@neotamia/ntacorn-contracts";

// Cron schedules of the backup policies (M5-I): five fields in UTC (minute, hour, day of month,
// month, day of week, 0 and 7 both Sunday) or a macro, as validateCronExpression accepts them. As in
// Vixie cron, when both day fields are restricted a day matching either one runs.

const MACROS: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
};
const RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
] as const;
/** No schedule waits longer than this between two runs (29 February on a Monday...). */
const SEARCH_LIMIT_MS = 8 * 366 * 86_400_000;

interface CronSchedule {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  daysRestricted: boolean;
  weekdaysRestricted: boolean;
}

function expand(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const [range = "*", stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    let [from, to] = [min, max];
    if (range !== "*") {
      const [start, end] = range.split("-").map(Number);
      from = start ?? min;
      // `5/15` runs from 5 to the end of the range, like `5-59/15`.
      to = end ?? (stepText === undefined ? from : max);
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

export function parseCronExpression(expression: string): CronSchedule {
  const issue = validateCronExpression(expression)[0];
  if (issue) throw new AcornError("VALIDATION_ERROR", issue.message, { path: issue.path });
  const value = expression.trim();
  const fields = (MACROS[value] ?? value).split(/\s+/);
  const [minutes, hours, days, months, weekdays] = fields.map((field, index) => {
    const [min, max] = RANGES[index] as (typeof RANGES)[number];
    return expand(field, min, max);
  }) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  if (weekdays.has(7)) weekdays.add(0);
  return {
    minutes,
    hours,
    days,
    months,
    weekdays,
    daysRestricted: !fields[2]?.startsWith("*"),
    weekdaysRestricted: !fields[4]?.startsWith("*"),
  };
}

function dayMatches(schedule: CronSchedule, date: Date): boolean {
  const day = schedule.days.has(date.getUTCDate());
  const weekday = schedule.weekdays.has(date.getUTCDay());
  if (schedule.daysRestricted && schedule.weekdaysRestricted) return day || weekday;
  return day && weekday;
}

/** The first minute strictly after `after` matching the expression, in UTC. */
export function nextCronOccurrence(expression: string, after: Date): Date {
  const schedule = parseCronExpression(expression);
  const date = new Date(after.getTime());
  date.setUTCSeconds(0, 0);
  date.setUTCMinutes(date.getUTCMinutes() + 1);
  const limit = after.getTime() + SEARCH_LIMIT_MS;
  while (date.getTime() <= limit) {
    if (!schedule.months.has(date.getUTCMonth() + 1)) {
      date.setUTCMonth(date.getUTCMonth() + 1, 1);
      date.setUTCHours(0, 0);
      continue;
    }
    if (!dayMatches(schedule, date)) {
      date.setUTCDate(date.getUTCDate() + 1);
      date.setUTCHours(0, 0);
      continue;
    }
    if (!schedule.hours.has(date.getUTCHours())) {
      date.setUTCHours(date.getUTCHours() + 1, 0);
      continue;
    }
    if (!schedule.minutes.has(date.getUTCMinutes())) {
      date.setUTCMinutes(date.getUTCMinutes() + 1);
      continue;
    }
    return date;
  }
  throw new AcornError("VALIDATION_ERROR", "The schedule never runs", { path: "/schedule" });
}
