# Recurrence rules: which days a rule selects

RecurrenceEngineV2 expands the day-level parts of an RRULE as RFC 5545
section 3.3.10 describes. This page states what is supported, by frequency,
and what is not. How a series keeps its wall-clock time across timezones and
DST is covered in [recurrence-timezones.md](recurrence-timezones.md).

DTSTART is always the first occurrence, whether or not it matches the rule.
COUNT counts occurrences, including DTSTART.

## Daily

`FREQ=DAILY` steps INTERVAL days. BYDAY, BYMONTH and BYMONTHDAY limit the
series to the days that match, so `FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR` is every
weekday. BYMONTHDAY accepts negative values (`-1` is the last day of the
month). COUNT counts matching days only.

## Weekly

`FREQ=WEEKLY` recurs on the weekdays in BYDAY, or on DTSTART's weekday.

## Monthly

Each month the rule lands on (every INTERVAL months from DTSTART's month) has
a set of days:

- Without BYMONTHDAY or BYDAY, DTSTART's day of the month. A month that does
  not have that day is skipped: a series on the 31st recurs in the seven
  months that have one. Use `BYMONTHDAY=-1` for the last day of every month.
- `BYMONTHDAY=1,15,-1`: those days, negative values counted from the end.
- `BYDAY=MO,WE`: every Monday and Wednesday of the month.
- `BYDAY=1MO,3MO,-1FR`: the first and third Monday and the last Friday.
- BYMONTHDAY with BYDAY: days that satisfy both (`BYDAY=FR;BYMONTHDAY=13`).
- BYMONTH keeps only the listed months.
- BYSETPOS then picks from the set by position:
  `BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1` is the last weekday of the month.

## Yearly

Each year the rule lands on has a set of days:

- Without any BY part, DTSTART's month and day. A series on 29 February
  recurs in leap years only.
- `BYMONTH=1,7`: DTSTART's day in each listed month.
- BYMONTHDAY: those days, in the BYMONTH months or in every month.
- `BYMONTH=11;BYDAY=4TH`: the fourth Thursday of November. With BYMONTH an
  ordinal counts within the month; without it, within the year
  (`BYDAY=20MO` is the twentieth Monday of the year). Without an ordinal,
  every such weekday.
- `BYYEARDAY=1,-1`: days of the year, negative values counted from the end.
- The parts combine by intersection, and BYSETPOS picks from the result.

## Rules that never match

A rule that selects no day, such as `BYMONTH=2;BYMONTHDAY=31`, ends after
DTSTART. The search for the next day gives up after 1000 months or years
(20000 days for a daily rule).

## How many occurrences a query returns

A range query through Calendar, EventStore, EnhancedCalendar or the ICS
export returns every occurrence in the range, up to
`RecurrenceEngineV2.MAX_OCCURRENCES_HARD_LIMIT` (10000) per series. When that
limit cuts a result short, a warning is logged once per process. Calling
`RecurrenceEngineV2.expandEvent` directly keeps its documented default of 365
unless `maxOccurrences` is given.

## Not supported

- BYWEEKNO is ignored.
- WKST is ignored: with `FREQ=WEEKLY` and INTERVAL above 1, weeks run from
  Sunday.
- BYHOUR is applied to daily rules only, and not together with BYDAY,
  BYMONTH or BYMONTHDAY. BYMINUTE and BYSECOND are ignored.
- BYDAY, BYMONTH and BYMONTHDAY do not limit weekly, hourly, minutely or
  secondly rules (BYDAY sets the weekdays of a weekly rule).
