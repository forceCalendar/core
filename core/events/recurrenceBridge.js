/**
 * Conversions between Event's wall-clock dates and the recurrence engine's
 * instants.
 *
 * Event keeps `start` and `end` as wall-clock carriers: Dates whose
 * host-local fields read as the wall clock in the event's zone, with the
 * true instants in `startUTC` and `endUTC`. RecurrenceEngineV2 anchors and
 * steps a series on true instants in the recurrence zone. Everything that
 * expands a stored Event goes through these helpers, so a series keeps its
 * wall-clock time in the event zone across DST changes whatever zone the
 * host runs in.
 */

import { TimezoneManager } from '../timezone/TimezoneManager.js';

/**
 * The event as the recurrence engine expects it, with `start` and `end` as
 * instants. Objects that carry no `startUTC`/`endUTC` (plain engine input)
 * are already instants and are returned unchanged.
 * @param {Object} event - Event or plain event data
 * @returns {Object} The event, or a view of it whose start and end are instants
 */
export function seriesAnchor(event) {
  const { startUTC, endUTC } = event;
  if (!(startUTC instanceof Date) || !(endUTC instanceof Date)) {
    return event;
  }
  if (
    startUTC.getTime() === new Date(event.start).getTime() &&
    endUTC.getTime() === new Date(event.end).getTime()
  ) {
    return event;
  }
  return Object.create(event, {
    start: { value: new Date(startUTC), enumerable: true },
    end: { value: new Date(endUTC), enumerable: true }
  });
}

/**
 * Wall-clock carrier for an instant in a zone
 * @param {Date|number} instant - The instant
 * @param {string} timezone - IANA zone the wall clock belongs to
 * @returns {Date} Date whose host-local fields read as the zone's wall clock
 */
export function toWallClock(instant, timezone) {
  const date = new Date(instant);
  const manager = TimezoneManager.getInstance();
  return readsAsHostClock(manager, date, timezone) ? date : manager.fromUTC(date, timezone);
}

/**
 * Instant for a wall-clock carrier in a zone
 * @param {Date|number} wallClock - Date whose host-local fields read as the zone's wall clock
 * @param {string} timezone - IANA zone the wall clock belongs to
 * @returns {Date} The instant
 */
export function toInstant(wallClock, timezone) {
  const date = new Date(wallClock);
  const manager = TimezoneManager.getInstance();
  return readsAsHostClock(manager, date, timezone) ? date : manager.toUTC(date, timezone);
}

/**
 * Whether the zone and the host read the same wall clock at this instant.
 * There the instant is its own carrier, and the only exact one inside a
 * repeated hour, which local Date fields cannot tell apart.
 * @param {TimezoneManager} manager - Timezone manager
 * @param {Date} date - The instant
 * @param {string} timezone - IANA zone
 * @returns {boolean}
 */
function readsAsHostClock(manager, date, timezone) {
  if (Number.isNaN(date.getTime())) {
    return true;
  }
  return manager.getTimezoneOffset(date, timezone, true) === date.getTimezoneOffset();
}

/**
 * Wall-clock start and end for an engine occurrence of a stored event.
 *
 * A timed occurrence keeps the engine's exact instants. An all-day
 * occurrence covers whole days on the calendar instead of an elapsed
 * duration, because a day with a DST change is 23 or 25 hours long: its end
 * is the end of the last day the master covers, counted from the
 * occurrence's own start day.
 * @param {Object} occurrence - Occurrence from RecurrenceEngineV2
 * @param {Object} event - The stored event the occurrence belongs to
 * @param {string} timezone - Zone the series was expanded in
 * @returns {{start: Date, end: Date, startUTC: Date, endUTC: Date, wholeDays: boolean}}
 */
export function occurrenceTimes(occurrence, event, timezone) {
  const endZone =
    event.endTimeZone && event.endTimeZone !== event.timeZone ? event.endTimeZone : timezone;
  const startUTC = new Date(occurrence.start);
  const start = toWallClock(startUTC, timezone);

  if (event.allDay && occurrence.allDay !== false) {
    const first = new Date(event.start);
    const last = new Date(event.end);
    const extraDays = Math.max(
      0,
      Math.round(
        (Date.UTC(last.getFullYear(), last.getMonth(), last.getDate()) -
          Date.UTC(first.getFullYear(), first.getMonth(), first.getDate())) /
          86400000
      )
    );
    const end = new Date(
      start.getFullYear(),
      start.getMonth(),
      start.getDate() + extraDays,
      23,
      59,
      59,
      999
    );
    return { start, end, startUTC, endUTC: toInstant(end, endZone), wholeDays: true };
  }

  const endUTC = new Date(occurrence.end);
  return { start, end: toWallClock(endUTC, endZone), startUTC, endUTC, wholeDays: false };
}

/**
 * Convert an engine occurrence (instants) of a stored event to the
 * wall-clock form the rest of the library uses: `start`/`end` as carriers
 * in the event's zones, `startUTC`/`endUTC` as the instants, and the id
 * built from the wall-clock start like {@link Event.occurrenceId}.
 * @param {Object} occurrence - Occurrence from RecurrenceEngineV2
 * @param {Object} event - The stored event the occurrence belongs to
 * @param {string} timezone - Zone the series was expanded in
 * @returns {Object} A copy of the occurrence in wall-clock form
 */
export function toWallClockOccurrence(occurrence, event, timezone) {
  const { start, end, startUTC, endUTC } = occurrenceTimes(occurrence, event, timezone);
  const converted = { ...occurrence, start, end, startUTC, endUTC };
  if (occurrence.recurringEventId !== undefined) {
    converted.id = `${occurrence.recurringEventId}_${start.getTime()}`;
    converted.originalStart = new Date(event.start);
  }
  return converted;
}
