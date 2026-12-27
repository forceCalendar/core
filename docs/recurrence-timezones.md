# V2 recurrence timezone contract

RecurrenceEngineV2 uses options.timezone, then event.timeZone, then UTC to
interpret its calendar steps. The timestamp in event.start anchors the series.
Generated start and end values are occurrence instants. The recurrence zone,
rather than the host zone, controls their calendar steps. Stored instance
overrides are applied afterward.

Daily, weekly, monthly, yearly and subdaily rules retain their existing calendar
setter behavior in the recurrence zone. Across a forward clock change, a missing
local time advances by the gap; that adjusted time carries into later steps.
Across a backward change, an ambiguous local time uses the earlier instant.
These are native Date setter semantics, including when the event zone is the
host zone. Subdaily rules are calendar increments, not a guarantee of constant
elapsed durations across a transition. Before instance overrides, each
occurrence's duration remains the original end minus start in milliseconds.
An override that changes start or end can also change its duration.

Seeking uses transitions in the recurrence zone. Range bounds and iterator
bounds compare generated recurrence instants before instance overrides, without
a second DST correction. An occurrence moved outside the requested window by an
override can still be returned; overrides can also change the iterator's output
order. These override semantics are unchanged.

Floating UNTIL and EXDATE values in RRULE strings use the recurrence zone; values ending
in Z remain UTC. Existing date-based exception and modification matching uses
the occurrence's calendar date in that zone. The default event zone participates
in expansion cache keys.

The handleDST option remains accepted for compatibility. It previously enabled
an additional correction after calendar stepping, which could move occurrences
outside a queried range. Stepping already resolves transitions, so true and false
now produce the same instants. false was never an elapsed-duration stepping API.

## Stored events: Calendar, EventStore and EnhancedCalendar

The engine works on instants. A stored Event keeps start and end as wall-clock
dates instead: Dates whose local fields read as the wall clock in the event's
zone, with the instants in startUTC and endUTC. An event in UTC is the one case
where the two are the same thing.

Everything that expands a stored series converts between the two. The series is
anchored on the event's startUTC and stepped in the event's zone, and each
occurrence is brought back to the form stored events use. This applies to
getEventsInRange, getEventsForDate, getEventsByDate, view data, getOccurrence,
iterateOccurrences, getNextOccurrence and takeOccurrences on Calendar and
EventStore, to the same methods on EnhancedCalendar, and to the ICS export with
expandRecurring.

- start and end of an occurrence are wall clock in the zone the series was
  expanded in; startUTC and endUTC are the instants.
- A series keeps its wall-clock time in its own zone across DST changes,
  whatever zone the host runs in.
- An occurrence id is the master id followed by the wall-clock start in
  milliseconds, so it equals `${masterId}_${occurrence.start.getTime()}`.
- Range arguments of getEventsInRange are wall clock in the query timezone.
  The after and before bounds of the lazy methods are instants.
- EnhancedCalendar.modifyOccurrence and cancelOccurrence take the occurrence's
  wall-clock start, as handed out by the calendar. A start or end given in the
  modifications is wall clock too.

A wall-clock time that falls inside the host zone's own DST gap cannot be held
in a local Date, so start reads an hour later on that one day. startUTC is exact.

## Limits of this correction

This change does not redefine Event's documented wall-clock carrier conventions,
or the legacy TimezoneManager.toUTC/fromUTC conversions, which read offsets
relative to the host zone. The startUTC and endUTC of an engine occurrence are
its start and end instants. This is not a claim that every timezone API is
host-independent.

The supported RRULE fields and their existing selection behavior are retained;
this change does not add RFC 5545 feature completeness or redefine month-end
selection. The legacy RecurrenceEngine remains unchanged apart from an optional
internal transition lookup used by V2's shared arithmetic seek. Which days a
rule selects is described in [recurrence-rules.md](recurrence-rules.md).

Stepping helpers such as getNextDate now reject an unknown explicit timezone,
consistent with using that timezone for calendar arithmetic. Previously these
helpers ignored the zone; expansion already rejected unknown zones. Calls that
omit the timezone retain local Date behavior.

Ancient-date support remains limited: year 0000/BCE can produce host-dependent
results because offset extraction does not handle the Intl era field. UTC-suffixed
RRULE dates in years 0000–0099 still inherit the legacy parser's 1900-year remapping.
The cross-host guarantee is not a claim that these ancient-date cases are fixed.

## Regression coverage

test-recurrence-store-cross-host replays a year of daily, weekly and monthly
series through Calendar, EnhancedCalendar and the ICS export on six host zones
and seven event zones, with expected instants taken from Intl.

The engine-level cross-host test generates expectations with native Date setters in six event
zones, then checks them on UTC, America/Los_Angeles, Asia/Kolkata and
Australia/Melbourne hosts. It covers all recurrence frequencies, DST gaps and
folds, half-hour transitions, supported monthly/yearly selection, millisecond
precision, bounds, COUNT, UNTIL, exceptions, modifications, iteration, and
seeking independently of a walk from DTSTART. The original 365-day UTC recurrence
queried through 2034 is also checked directly.
