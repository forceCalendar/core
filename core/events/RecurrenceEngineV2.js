/**
 * RecurrenceEngineV2 - Enhanced recurrence engine with advanced features
 * Handles modified instances, complex timezone transitions, and performance optimization
 */

import { TimezoneManager } from '../timezone/TimezoneManager.js';
import { RecurrenceEngine } from './RecurrenceEngine.js';
import { RRuleParser } from './RRuleParser.js';
import { RecurrenceDate } from './RecurrenceDate.js';

const DAY = 86400000;

const WEEKDAYS = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

const ALL_MONTHS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

// How far a rule is searched for its next matching day before the series is
// treated as finished: calendar days for a filtered daily rule, months or
// years for a monthly or yearly one. A rule that can never match, such as
// BYMONTH=2;BYMONTHDAY=31, ends there instead of looping.
const DAY_SEARCH_LIMIT = 20000;
const PERIOD_SEARCH_LIMIT = 1000;

const list = value => (Array.isArray(value) ? value : []);
const daysInMonth = (year, month) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

// An expansion cut short by MAX_OCCURRENCES_HARD_LIMIT is reported once per
// process rather than on every render
let occurrenceLimitWarned = false;
function warnOccurrenceLimit(eventId) {
  if (occurrenceLimitWarned) {
    return;
  }
  occurrenceLimitWarned = true;
  console.warn(
    `RecurrenceEngineV2: expansion of event ${eventId} stopped at ${RecurrenceEngineV2.MAX_OCCURRENCES_HARD_LIMIT} occurrences before the end of the range; results are truncated`
  );
}

// An expansion cut short by MAX_ITERATIONS_HARD_LIMIT is reported once per
// process rather than on every render
let iterationLimitWarned = false;
function warnIterationLimit(eventId) {
  if (iterationLimitWarned) {
    return;
  }
  iterationLimitWarned = true;
  console.warn(
    `RecurrenceEngineV2: expansion of event ${eventId} stopped after ${RecurrenceEngineV2.MAX_ITERATIONS_HARD_LIMIT} steps without reaching the end of the range; results are truncated`
  );
}

export class RecurrenceEngineV2 {
  // Hard limit to prevent resource exhaustion regardless of caller input
  static MAX_OCCURRENCES_HARD_LIMIT = 10000;

  // Hard limit on expansion loop iterations (every occurrence stepped
  // through, inside the range or not) so a rule that cannot be seeked
  // arithmetically still terminates in bounded time
  static MAX_ITERATIONS_HARD_LIMIT = 100000;

  constructor() {
    // Use singleton to share cache across all components
    this.tzManager = TimezoneManager.getInstance();
    this.systemTimezone = this.tzManager.getSystemTimezone();

    // Cache for expanded occurrences
    this.occurrenceCache = new Map();
    this.cacheSize = 100;

    // Modified instances storage
    this.modifiedInstances = new Map(); // eventId -> Map(occurrenceDate -> modifications)

    // Exception storage with reasons
    this.exceptionStore = new Map(); // eventId -> Map(date -> reason)
  }

  /**
   * Expand recurring event with advanced handling
   *
   * Occurrences before rangeStart are skipped without being generated for
   * the rules seekToRange can seek: DAILY (without BYHOUR), WEEKLY (with or
   * without BYDAY), HOURLY, MINUTELY and SECONDLY. Such a series that started years
   * before the queried window is expanded at the same cost as one that
   * started yesterday. MONTHLY and YEARLY rules, and DAILY with BYHOUR,
   * are stepped from DTSTART; they take few enough steps per year that
   * this is cheap, but an expansion that would need more than
   * MAX_ITERATIONS_HARD_LIMIT steps is truncated (with one console.warn
   * per process).
   *
   * @param {import('./Event.js').Event} event - Recurring event
   * @param {Date} rangeStart - Start of expansion range
   * @param {Date} rangeEnd - End of expansion range
   * @param {Object} options - Expansion options
   * @param {number} [options.maxOccurrences=365] - Maximum number of occurrences to
   *   return. Only occurrences inside the range count towards this limit.
   * @param {boolean} [options.includeModified=true] - Apply stored instance modifications
   * @param {boolean} [options.includeCancelled=false] - Return exception dates as cancelled occurrences
   * @param {string} [options.timezone] - Timezone for expansion (defaults to the event's)
   * @param {boolean} [options.handleDST=true] - Compatibility option. Calendar stepping
   *   always resolves transitions in the recurrence zone; no extra DST shift is applied.
   * @returns {import('../types.js').ExpandedOccurrence[]} Expanded occurrences
   */
  expandEvent(event, rangeStart, rangeEnd, options = {}) {
    const {
      maxOccurrences: requestedMax = 365,
      includeModified = true,
      includeCancelled = false,
      timezone = event.timeZone || 'UTC'
    } = options;

    // Enforce hard limit regardless of caller-provided value
    const maxOccurrences = Math.min(requestedMax, RecurrenceEngineV2.MAX_OCCURRENCES_HARD_LIMIT);

    // Check cache
    const cacheKey = this.getCacheKey(event, rangeStart, rangeEnd, options);
    if (this.occurrenceCache.has(cacheKey)) {
      return this.cloneOccurrences(this.occurrenceCache.get(cacheKey));
    }

    if (!event.recurring || !event.recurrenceRule) {
      return this.cloneOccurrences([this.createOccurrence(event, event.start, event.end)]);
    }

    const rule = this._parseRule(event.recurrenceRule, timezone);
    const occurrences = [];
    const duration = event.end - event.start;

    // Initialize expansion state. `count` is the number of steps taken from
    // DTSTART, which is what RFC 5545 COUNT measures.
    const state = {
      currentDate: new Date(event.start),
      count: 0,
      stuckIterations: 0,
      anchor: this._anchor(event.start, timezone)
    };

    this.seekToRange(state, rule, rangeStart, rangeEnd, timezone);

    // Expand occurrences
    let iterations = 0;
    let finished = false;
    while (
      state.currentDate <= rangeEnd &&
      occurrences.length < maxOccurrences &&
      iterations < RecurrenceEngineV2.MAX_ITERATIONS_HARD_LIMIT
    ) {
      iterations++;
      if (state.currentDate >= rangeStart) {
        const occurrence = this._applyOverrides(
          event,
          this.generateOccurrence(event, state.currentDate, duration, timezone, state),
          rule,
          includeCancelled,
          includeModified,
          timezone
        );
        if (occurrence) {
          occurrences.push(occurrence);
        }
      }

      // Get next occurrence date
      const previousTimestamp = state.currentDate.getTime();
      state.currentDate = this.getNextDate(state.currentDate, rule, timezone, state);
      state.count++;

      if (state.currentDate.getTime() <= previousTimestamp) {
        state.stuckIterations++;
        if (state.stuckIterations >= 3) {
          finished = true;
          break;
        }
      } else {
        state.stuckIterations = 0;
      }

      // Check COUNT limit
      if (rule.count && state.count >= rule.count) {
        finished = true;
        break;
      }

      // Check UNTIL limit
      if (rule.until && state.currentDate > rule.until) {
        finished = true;
        break;
      }
    }

    if (
      iterations >= RecurrenceEngineV2.MAX_ITERATIONS_HARD_LIMIT &&
      state.currentDate <= rangeEnd &&
      occurrences.length < maxOccurrences
    ) {
      warnIterationLimit(event.id);
    }

    if (
      !finished &&
      maxOccurrences === RecurrenceEngineV2.MAX_OCCURRENCES_HARD_LIMIT &&
      occurrences.length >= maxOccurrences &&
      state.currentDate <= rangeEnd
    ) {
      warnOccurrenceLimit(event.id);
    }

    // Cache results
    this.cacheOccurrences(cacheKey, occurrences);

    return this.cloneOccurrences(occurrences);
  }

  /**
   * Lazily iterate the occurrences of an event in chronological order.
   *
   * Yields what expandEvent returns for the window, one occurrence at a
   * time and without the expansion cache: stored instance modifications
   * and exceptions are applied as each occurrence is produced, so changes
   * made through addModifiedInstance or addException are visible on the
   * next pull. Rules seekToRange can seek (daily, weekly, hourly,
   * minutely, secondly) jump straight to `after` using transitions in the
   * recurrence zone. No post-generation DST correction is applied.
   *
   * Both bounds are exclusive unless `inclusive` is set: an occurrence that
   * starts exactly at `after` or `before` is skipped by default, so
   * iterating from a known occurrence's start continues the series without
   * repeating it; with `inclusive: true` the window is closed on both ends
   * like expandEvent's range. A non-recurring event yields its single
   * occurrence when it falls inside the window. Iteration ends at COUNT or
   * UNTIL, at `before`, or — as a guard for rules that produce no
   * occurrences — after MAX_ITERATIONS_HARD_LIMIT consecutive steps
   * without one. The generator is single-use; call again for a fresh one.
   *
   * @example
   * const engine = new RecurrenceEngineV2();
   * for (const occurrence of engine.iterateOccurrences(event, { after: new Date() })) {
   *   if (occurrence.start > deadline) break;
   *   schedule(occurrence);
   * }
   *
   * @param {import('./Event.js').Event} event - The event to iterate
   * @param {import('../types.js').ExpandedOccurrenceIteratorOptions} [options={}] - Window and expansion options
   * @returns {Generator<import('../types.js').ExpandedOccurrence, void, undefined>} Occurrences in chronological order
   * @throws {TypeError} If `after` or `before` is not a valid Date or timestamp
   */
  iterateOccurrences(event, options = {}) {
    const window = RecurrenceEngine._occurrenceWindow(options);
    if (!event.recurring || !event.recurrenceRule) {
      return this._iterateSingle(event, window);
    }
    const {
      includeModified = true,
      includeCancelled = false,
      timezone = event.timeZone || 'UTC'
    } = options;
    return this._iterateRule(event, this._parseRule(event.recurrenceRule, timezone), window, {
      includeModified,
      includeCancelled,
      timezone
    });
  }

  /**
   * First occurrence of an event after an instant, or null when the series
   * has no occurrence after it. `after` is exclusive unless
   * `options.inclusive` is set, so passing the start of a known occurrence
   * returns the one that follows it.
   *
   * @example
   * const upcoming = engine.nextOccurrence(event, new Date());
   *
   * @param {import('./Event.js').Event} event - The event to query
   * @param {Date|number} [after=null] - Instant to search from (defaults to the series start)
   * @param {import('../types.js').ExpandedOccurrenceIteratorOptions} [options={}] - Further options
   * @returns {import('../types.js').ExpandedOccurrence|null} The next occurrence, or null
   */
  nextOccurrence(event, after = null, options = {}) {
    for (const occurrence of this.iterateOccurrences(event, { ...options, after })) {
      return occurrence;
    }
    return null;
  }

  /**
   * The first `count` occurrences of an event inside a window, generated
   * lazily so an open-ended series costs only the occurrences taken.
   * `count` is capped at MAX_OCCURRENCES_HARD_LIMIT; fewer are returned
   * when the series or the window ends first.
   *
   * @example
   * const nextFive = engine.takeOccurrences(event, 5, { after: new Date() });
   *
   * @param {import('./Event.js').Event} event - The event to query
   * @param {number} count - Maximum number of occurrences to return (fractions are floored)
   * @param {import('../types.js').ExpandedOccurrenceIteratorOptions} [options={}] - Window and expansion options
   * @returns {import('../types.js').ExpandedOccurrence[]} Up to `count` occurrences in chronological order
   */
  takeOccurrences(event, count, options = {}) {
    const limit = Math.floor(Math.min(count, RecurrenceEngineV2.MAX_OCCURRENCES_HARD_LIMIT));
    const taken = [];
    if (!(limit > 0)) {
      return taken;
    }
    for (const occurrence of this.iterateOccurrences(event, options)) {
      taken.push(occurrence);
      if (taken.length >= limit) {
        break;
      }
    }
    return taken;
  }

  /**
   * Yield a non-recurring event's single occurrence if it starts inside
   * the window
   * @param {import('./Event.js').Event} event - The event
   * @param {{ startMs: number, endMs: number }} window - Inclusive bounds
   * @returns {Generator<import('../types.js').ExpandedOccurrence, void, undefined>}
   * @private
   */
  *_iterateSingle(event, window) {
    const ms = new Date(event.start).getTime();
    if (ms >= window.startMs && ms <= window.endMs) {
      yield this.cloneOccurrence(this.createOccurrence(event, event.start, event.end));
    }
  }

  /**
   * Lazy counterpart of the expandEvent loop: seeks to the window, then
   * steps the zoned cursor and yields each in-window occurrence with the
   * same exception handling and instance modifications.
   * @private
   */
  *_iterateRule(event, rule, window, options) {
    const { includeModified, includeCancelled, timezone } = options;
    const duration = event.end - event.start;
    const state = {
      currentDate: new Date(event.start),
      count: 0,
      stuckIterations: 0,
      anchor: this._anchor(event.start, timezone)
    };
    if (Number.isNaN(state.currentDate.getTime()) || window.startMs > window.endMs) {
      return;
    }

    if (Number.isFinite(window.startMs)) {
      const rangeStart = new Date(window.startMs);
      this.seekToRange(state, rule, rangeStart, rangeStart, timezone);
    }

    let idleSteps = 0;
    while (state.currentDate.getTime() <= window.endMs) {
      const currentMs = state.currentDate.getTime();
      if (currentMs >= window.startMs) {
        const occurrence = this._applyOverrides(
          event,
          this.generateOccurrence(event, state.currentDate, duration, timezone, state),
          rule,
          includeCancelled,
          includeModified,
          timezone
        );
        if (occurrence) {
          idleSteps = 0;
          yield this.cloneOccurrence(occurrence);
        }
      }

      state.currentDate = this.getNextDate(state.currentDate, rule, timezone, state);
      state.count++;

      if (state.currentDate.getTime() <= currentMs) {
        state.stuckIterations++;
        if (state.stuckIterations >= 3) {
          return;
        }
      } else {
        state.stuckIterations = 0;
      }

      if (rule.count && state.count >= rule.count) {
        return;
      }
      if (rule.until && state.currentDate > rule.until) {
        return;
      }
      idleSteps++;
      if (idleSteps >= RecurrenceEngineV2.MAX_ITERATIONS_HARD_LIMIT) {
        warnIterationLimit(event.id);
        return;
      }
    }
  }

  /**
   * Apply exceptions and stored instance modifications to a generated
   * occurrence
   * @param {import('./Event.js').Event} event - The recurring event
   * @param {Object} occurrence - Occurrence from generateOccurrence
   * @param {Object} rule - Parsed recurrence rule
   * @param {boolean} includeCancelled - Return exception dates as cancelled occurrences
   * @param {boolean} includeModified - Apply stored instance modifications
   * @returns {Object|null} The occurrence, or null when it is excluded
   * @private
   */
  _applyOverrides(event, occurrence, rule, includeCancelled, includeModified, timezone) {
    if (!occurrence) {
      return null;
    }
    if (this.isException(event.id, occurrence.start, rule, timezone)) {
      if (!includeCancelled) {
        return null;
      }
      occurrence.status = 'cancelled';
      occurrence.cancellationReason = this.getExceptionReason(event.id, occurrence.start, timezone);
    }
    if (includeModified) {
      const modified = this.getModifiedInstance(event.id, occurrence.start, timezone);
      if (modified) {
        Object.assign(occurrence, modified);
        occurrence.isModified = true;
      }
    }
    return occurrence;
  }

  /**
   * Move the expansion cursor to the last occurrence before the range
   * without stepping through every occurrence in between.
   *
   * Applies to rules whose step is a fixed duration between recurrence-zone
   * transitions (plain DAILY and WEEKLY, HOURLY, MINUTELY, SECONDLY) and to WEEKLY
   * rules with BYDAY, whose steps repeat in a weekly cycle; the steps that
   * cross a transition are taken with getNextDate so the result is exactly
   * what stepping from DTSTART would produce. Never seeks past UNTIL, and
   * counts skipped steps against COUNT.
   *
   * @param {Object} state - Expansion state (currentDate and count are updated)
   * @param {Object} rule - Parsed recurrence rule
   * @param {Date} rangeStart - Start of expansion range
   * @param {Date} rangeEnd - End of expansion range
   * @param {string} timezone - Expansion timezone
   */
  seekToRange(state, rule, rangeStart, rangeEnd, timezone) {
    if (rule.freq === 'WEEKLY' && rule.byDay && rule.byDay.length > 0) {
      this._seekWeekCycle(state, rule, rangeStart, rangeEnd, timezone);
      return;
    }
    const stepMs = this.getFixedStepMs(rule);
    if (stepMs <= 0) {
      return;
    }
    let targetMs = rangeStart.getTime();
    if (rule.until) {
      // Rule objects may carry UNTIL as a string; an unparseable value
      // compares false and leaves the target alone
      const untilMs = new Date(rule.until).getTime();
      if (untilMs < targetMs) {
        targetMs = untilMs;
      }
    }
    const fromMs = state.currentDate.getTime();
    if (!(fromMs < targetMs)) {
      return;
    }
    const seek = RecurrenceEngine._seekFixedStep(
      fromMs,
      targetMs,
      rangeEnd.getTime(),
      stepMs,
      rule.count ? rule.count - 1 : Infinity,
      cursor => cursor.setTime(this.getNextDate(cursor, rule, timezone, state).getTime()),
      (from, to) => this.tzManager.getNextTransition(timezone, from, to, true)
    );
    state.currentDate = new Date(seek.ms);
    state.count = seek.steps;
  }

  /**
   * Seek for WEEKLY rules with BYDAY. getNextWeekly picks the next weekday
   * from the BYDAY list (in list order), so the step from each weekday is
   * fixed and the walk from DTSTART settles into a cycle of weekdays that
   * repeats every whole number of weeks. The cursor is stepped one
   * occurrence at a time until it is on that cycle (at most six steps),
   * then whole cycles are skipped arithmetically between recurrence-zone
   * transitions, exactly as seekToRange does for fixed steps.
   * @param {Object} state - Expansion state (currentDate and count are updated)
   * @param {Object} rule - Parsed recurrence rule
   * @param {Date} rangeStart - Start of expansion range
   * @param {Date} rangeEnd - End of expansion range
   * @param {string} timezone - Expansion timezone
   * @private
   */
  _seekWeekCycle(state, rule, rangeStart, rangeEnd, timezone) {
    const deltas = this._weekdayDeltas(rule);
    if (!deltas) {
      return;
    }
    let targetMs = rangeStart.getTime();
    if (rule.until) {
      const untilMs = new Date(rule.until).getTime();
      if (untilMs < targetMs) {
        targetMs = untilMs;
      }
    }
    if (!(state.currentDate.getTime() < targetMs)) {
      return;
    }
    const maxSteps = rule.count ? rule.count - 1 : Infinity;

    // Follow the weekday graph from the cursor until a weekday repeats:
    // the steps before the repeat lead in to the cycle
    const path = [];
    const seen = new Map();
    let weekday = this._recurrenceDate(state.currentDate, timezone).getDay();
    while (!seen.has(weekday)) {
      seen.set(weekday, path.length);
      path.push(weekday);
      weekday = (weekday + deltas[weekday]) % 7;
    }
    const leadIn = seen.get(weekday);
    const cycleSteps = path.length - leadIn;
    let cycleDays = 0;
    for (let i = leadIn; i < path.length; i++) {
      cycleDays += deltas[path[i]];
    }

    // Lead-in: single steps, identical to the expansion loop's
    for (let i = 0; i < leadIn; i++) {
      if (state.count >= maxSteps) {
        return;
      }
      const next = this.getNextDate(state.currentDate, rule, timezone, state);
      if (!(next.getTime() < targetMs)) {
        return; // the next step lands in the range; the loop takes it
      }
      state.currentDate = next;
      state.count++;
    }

    const seek = RecurrenceEngine._seekFixedStep(
      state.currentDate.getTime(),
      targetMs,
      rangeEnd.getTime(),
      cycleDays * DAY,
      Math.floor((maxSteps - state.count) / cycleSteps),
      cursor => {
        for (let i = 0; i < cycleSteps; i++) {
          cursor.setTime(this.getNextDate(cursor, rule, timezone, state).getTime());
        }
      },
      (from, to) => this.tzManager.getNextTransition(timezone, from, to, true)
    );
    state.currentDate = new Date(seek.ms);
    state.count += seek.steps * cycleSteps;
  }

  /**
   * Days getNextWeekly adds from each weekday (index 0-6) for a WEEKLY
   * rule with BYDAY, or null when the rule cannot be seeked (an invalid
   * interval or day code, which the expansion loop handles as before)
   * @param {Object} rule - Parsed recurrence rule
   * @returns {number[]|null} Delta table indexed by Date#getDay()
   * @private
   */
  _weekdayDeltas(rule) {
    const interval = rule.interval;
    if (!Number.isInteger(interval) || interval <= 0) {
      return null;
    }
    const targets = this._weekdayTargets(rule);
    if (targets.some(target => target === undefined)) {
      return null;
    }
    const deltas = [];
    for (let weekday = 0; weekday < 7; weekday++) {
      const next = targets.find(target => target > weekday);
      deltas[weekday] =
        next !== undefined ? next - weekday : 7 - weekday + targets[0] + 7 * (interval - 1);
    }
    return deltas;
  }

  /**
   * Weekday numbers (Date#getDay) of a rule's BYDAY entries in ascending
   * order, computed once per parsed rule. Invalid day codes map to
   * undefined and sort last.
   * @param {Object} rule - Parsed recurrence rule with byDay
   * @returns {number[]} Sorted weekday numbers
   * @private
   */
  _weekdayTargets(rule) {
    if (!rule._weekdayTargets) {
      rule._weekdayTargets = rule.byDay
        .map(byDay => {
          const parsed = RRuleParser.parseByDayToken(byDay);
          return parsed ? WEEKDAYS[parsed.weekday] : undefined;
        })
        .sort((a, b) => (a === undefined) - (b === undefined) || a - b);
    }
    return rule._weekdayTargets;
  }

  /**
   * Milliseconds per step for rules getNextDate advances by a fixed
   * duration while the recurrence zone UTC offset is constant
   * @param {Object} rule - Parsed recurrence rule
   * @returns {number} Step length in milliseconds, or 0 when not fixed
   */
  getFixedStepMs(rule) {
    const interval = rule.interval;
    if (!Number.isInteger(interval) || interval <= 0) {
      return 0;
    }
    switch (rule.freq) {
      case 'DAILY':
        // Day filters make the step irregular, and COUNT counts matches only
        return (rule.byHour && rule.byHour.length > 0) || this._hasDayFilters(rule)
          ? 0
          : interval * DAY;
      case 'WEEKLY':
        return rule.byDay && rule.byDay.length > 0 ? 0 : 7 * interval * DAY;
      case 'HOURLY':
        return interval * 3600000;
      case 'MINUTELY':
        return interval * 60000;
      case 'SECONDLY':
        return interval * 1000;
      default:
        return 0;
    }
  }

  /**
   * Generate a single occurrence with timezone handling
   */
  generateOccurrence(event, date, duration, timezone, _state) {
    const start = new Date(date);
    const end = new Date(date.getTime() + duration);

    // The cursor is already an instant resolved in the recurrence zone. A
    // second DST adjustment here would shift it outside the requested window.

    return {
      id: `${event.id}_${start.getTime()}`,
      recurringEventId: event.id,
      title: event.title,
      start,
      end,
      // start and end are instants already
      startUTC: new Date(start),
      endUTC: new Date(end),
      timezone,
      originalStart: event.start,
      allDay: event.allDay,
      description: event.description,
      location: event.location,
      categories: event.categories,
      status: 'confirmed',
      isRecurring: true,
      isModified: false
    };
  }

  /** Parse floating UNTIL/EXDATE values in the recurrence zone, not the host. @private */
  _parseRule(input, timezone) {
    const rule = RRuleParser.parse(input);
    if (typeof input === 'string') {
      for (const part of input.toUpperCase().split(';')) {
        const [key, value] = part.split('=');
        if (key === 'UNTIL') {
          rule.until = this._parseRuleDate(value, timezone);
        } else if (key === 'EXDATE') {
          rule.exceptions = value
            .split(',')
            .map(date => this._parseRuleDate(date.trim(), timezone));
        }
      }
    }
    return rule;
  }

  /** @private */
  _parseRuleDate(value, timezone) {
    if (!/^\d{8}(T\d{6})?$/.test(value)) {
      return RRuleParser.parseDateTime(value);
    }
    const wall = new Date(0);
    wall.setUTCFullYear(+value.slice(0, 4), +value.slice(4, 6) - 1, +value.slice(6, 8));
    wall.setUTCHours(+value.slice(9, 11), +value.slice(11, 13), +value.slice(13, 15), 0);
    const date = new RecurrenceDate(wall, timezone);
    date._resolve(wall.getTime());
    return new Date(date);
  }

  /**
   * Use native setters when the requested zone is the host zone, and an
   * equivalent zoned cursor otherwise. Public helpers without a zone retain
   * their local Date behavior.
   * @private
   */
  _recurrenceDate(date, timezone) {
    if (!timezone || timezone === this.systemTimezone) {
      return new Date(date);
    }
    return new RecurrenceDate(date, timezone);
  }

  /**
   * Get next occurrence date with complex pattern support
   */
  getNextDate(currentDate, rule, timezone, _state = {}) {
    const next = this._recurrenceDate(currentDate, timezone);

    switch (rule.freq) {
      case 'DAILY':
        return this.getNextDaily(next, rule, timezone);

      case 'WEEKLY':
        return this.getNextWeekly(next, rule, timezone);

      case 'MONTHLY':
        return this.getNextMonthly(next, rule, timezone, _state);

      case 'YEARLY':
        return this.getNextYearly(next, rule, timezone, _state);

      case 'HOURLY':
        next.setHours(next.getHours() + rule.interval);
        return new Date(next);

      case 'MINUTELY':
        next.setMinutes(next.getMinutes() + rule.interval);
        return new Date(next);

      case 'SECONDLY':
        next.setSeconds(next.getSeconds() + rule.interval);
        return new Date(next);

      default:
        // Fallback to daily
        next.setDate(next.getDate() + rule.interval);
        return new Date(next);
    }
  }

  /**
   * Get next daily occurrence.
   *
   * BYMONTH, BYMONTHDAY and BYDAY limit a daily rule to the days that match
   * (RFC 5545 section 3.3.10), so FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR is every
   * weekday. Returns an invalid date when no later day matches.
   */
  getNextDaily(date, rule, timezone) {
    const next = this._recurrenceDate(date, timezone);

    if (this._hasDayFilters(rule)) {
      // Search on calendar days alone and move the cursor once, so its time
      // of day is carried over as it is for an unfiltered step
      const day = new Date(Date.UTC(next.getFullYear(), next.getMonth(), next.getDate()));
      let steps = 0;
      do {
        if (++steps > DAY_SEARCH_LIMIT) {
          return new Date(NaN);
        }
        day.setUTCDate(day.getUTCDate() + rule.interval);
      } while (!this._matchesDayFilters(day, rule));
      next.setFullYear(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
      return new Date(next);
    }

    next.setDate(next.getDate() + rule.interval);

    // Apply BYHOUR, BYMINUTE, BYSECOND if specified
    if (rule.byHour && rule.byHour.length > 0) {
      const currentHour = next.getHours();
      const nextHour = rule.byHour.find(h => h > currentHour);
      if (nextHour !== undefined) {
        next.setHours(nextHour);
      } else {
        // Move to next day and use first hour
        next.setDate(next.getDate() + 1);
        next.setHours(rule.byHour[0]);
      }
    }

    return new Date(next);
  }

  /**
   * Get next weekly occurrence with BYDAY support
   */
  getNextWeekly(date, rule, timezone) {
    const next = this._recurrenceDate(date, timezone);

    if (rule.byDay && rule.byDay.length > 0) {
      // BYDAY is a set: the next weekday in it after the current one, or the
      // earliest one INTERVAL weeks on when the week has none left
      const targets = this._weekdayTargets(rule);
      const currentDay = next.getDay();
      const nextDay = targets.find(target => target > currentDay);
      let daysToAdd;
      if (nextDay !== undefined) {
        daysToAdd = nextDay - currentDay;
      } else {
        daysToAdd = 7 - currentDay + targets[0];

        // Apply interval for weekly recurrence
        if (rule.interval > 1) {
          daysToAdd += 7 * (rule.interval - 1);
        }
      }

      next.setDate(next.getDate() + daysToAdd);
    } else {
      // Simple weekly interval
      next.setDate(next.getDate() + 7 * rule.interval);
    }

    return new Date(next);
  }

  /**
   * Get next monthly occurrence.
   *
   * Each month the rule lands on has a set of days (see _periodDays): the
   * next one after the cursor is taken, moving on INTERVAL months at a time
   * past months that have none. A rule on the 31st therefore skips the
   * shorter months, as RFC 5545 requires, rather than drifting.
   * @param {Date} date - Current occurrence
   * @param {Object} rule - Parsed recurrence rule
   * @param {string} [timezone] - Recurrence timezone
   * @param {Object} [state] - Expansion state; `anchor` holds DTSTART's month and day
   * @returns {Date} Next occurrence, or an invalid date when there is none
   */
  getNextMonthly(date, rule, timezone, state = {}) {
    const next = this._recurrenceDate(date, timezone);
    const anchor = state.anchor || { month: next.getMonth(), day: next.getDate() };
    const today = next.getDate();
    let year = next.getFullYear();
    let month = next.getMonth();

    let days = this._periodDays(year, month, rule, anchor).filter(entry => entry.day > today);
    for (let skipped = 0; days.length === 0; skipped++) {
      if (skipped >= PERIOD_SEARCH_LIMIT) {
        return new Date(NaN);
      }
      month += rule.interval;
      year += Math.floor(month / 12);
      month %= 12;
      days = this._periodDays(year, month, rule, anchor);
    }

    next.setFullYear(year, month, days[0].day);
    return new Date(next);
  }

  /**
   * Get next yearly occurrence.
   *
   * Works like getNextMonthly with the year as the period, so a rule can
   * yield several days a year (BYMONTH=1,7), the nth weekday of a month
   * (BYMONTH=11;BYDAY=4TH) or of the year (BYDAY=20MO), and a series on
   * 29 February recurs in leap years only. BYWEEKNO is not supported.
   * @param {Date} date - Current occurrence
   * @param {Object} rule - Parsed recurrence rule
   * @param {string} [timezone] - Recurrence timezone
   * @param {Object} [state] - Expansion state; `anchor` holds DTSTART's month and day
   * @returns {Date} Next occurrence, or an invalid date when there is none
   */
  getNextYearly(date, rule, timezone, state = {}) {
    const next = this._recurrenceDate(date, timezone);
    const anchor = state.anchor || { month: next.getMonth(), day: next.getDate() };
    const today = next.getMonth() * 100 + next.getDate();
    let year = next.getFullYear();

    let days = this._periodDays(year, null, rule, anchor).filter(
      entry => entry.month * 100 + entry.day > today
    );
    for (let skipped = 0; days.length === 0; skipped++) {
      if (skipped >= PERIOD_SEARCH_LIMIT) {
        return new Date(NaN);
      }
      year += rule.interval;
      days = this._periodDays(year, null, rule, anchor);
    }

    next.setFullYear(year, days[0].month, days[0].day);
    return new Date(next);
  }

  /**
   * The days a monthly or yearly rule selects in one period, in order.
   *
   * Follows the RFC 5545 expansion table: BYMONTH limits a monthly rule and
   * expands a yearly one; BYMONTHDAY and BYYEARDAY accept negative values
   * counted from the end; BYDAY takes every listed weekday, or the nth one
   * when it carries an ordinal, counted within the month (within the year
   * for a yearly rule without BYMONTH); the BY parts combine by
   * intersection and BYSETPOS then picks from the result. Without
   * BYMONTHDAY, BYYEARDAY or BYDAY the day (and for a yearly rule without
   * BYMONTH the month) comes from DTSTART.
   * @param {number} year - Calendar year
   * @param {number|null} month - Month (0-11) for a monthly rule, null for a yearly one
   * @param {Object} rule - Parsed recurrence rule
   * @param {{month: number, day: number}} anchor - DTSTART's month and day
   * @returns {Array<{month: number, day: number}>} Selected days in calendar order
   * @private
   */
  _periodDays(year, month, rule, anchor) {
    const byMonth = list(rule.byMonth);
    const byMonthDay = list(rule.byMonthDay);
    const byYearDay = month === null ? list(rule.byYearDay) : [];
    const byDay = this._byDayEntries(rule);
    const plain = byMonthDay.length === 0 && byYearDay.length === 0 && byDay.length === 0;

    let months;
    if (month !== null) {
      months = byMonth.length > 0 && !byMonth.includes(month + 1) ? [] : [month];
    } else if (byMonth.length > 0) {
      months = [...new Set(byMonth.map(value => value - 1))].sort((a, b) => a - b);
    } else {
      months = plain ? [anchor.month] : ALL_MONTHS;
    }

    const countInYear = month === null && byMonth.length === 0;
    const yearStart = Date.UTC(year, 0, 1);
    const yearLength = Math.round((Date.UTC(year + 1, 0, 1) - yearStart) / DAY);

    const days = [];
    for (const current of months) {
      const monthLength = daysInMonth(year, current);
      for (let day = 1; day <= monthLength; day++) {
        if (plain) {
          if (day === anchor.day) {
            days.push({ month: current, day });
          }
          continue;
        }
        if (
          byMonthDay.length > 0 &&
          !byMonthDay.includes(day) &&
          !byMonthDay.includes(day - monthLength - 1)
        ) {
          continue;
        }
        const time = Date.UTC(year, current, day);
        const dayOfYear = Math.round((time - yearStart) / DAY) + 1;
        if (
          byYearDay.length > 0 &&
          !byYearDay.includes(dayOfYear) &&
          !byYearDay.includes(dayOfYear - yearLength - 1)
        ) {
          continue;
        }
        if (byDay.length > 0) {
          const weekday = new Date(time).getUTCDay();
          const position = countInYear ? dayOfYear : day;
          const length = countInYear ? yearLength : monthLength;
          const fromStart = Math.floor((position - 1) / 7) + 1;
          const fromEnd = -(Math.floor((length - position) / 7) + 1);
          const matches = byDay.some(
            entry =>
              entry.weekday === weekday &&
              (entry.nth === null || entry.nth === fromStart || entry.nth === fromEnd)
          );
          if (!matches) {
            continue;
          }
        }
        days.push({ month: current, day });
      }
    }

    const bySetPos = list(rule.bySetPos);
    if (bySetPos.length === 0) {
      return days;
    }
    const picked = new Set(
      bySetPos.map(position => (position > 0 ? position - 1 : days.length + position))
    );
    return days.filter((_, index) => picked.has(index));
  }

  /**
   * BYDAY as weekday numbers with their ordinals, parsed once per rule.
   * Accepts the string format from RRuleParser ("MO", "2TU", "-1FR") and
   * { nth, weekday }.
   * @param {Object} rule - Parsed recurrence rule
   * @returns {Array<{weekday: number, nth: number|null}>}
   * @throws {RangeError} If an entry does not name a weekday
   * @private
   */
  _byDayEntries(rule) {
    if (!rule._byDayEntries) {
      rule._byDayEntries = list(rule.byDay).map(byDay => {
        const parsed = RRuleParser.parseByDayToken(byDay);
        if (!parsed) {
          throw new RangeError(this._invalidWeekdayMessage(byDay));
        }
        return { weekday: WEEKDAYS[parsed.weekday], nth: parsed.nth };
      });
    }
    return rule._byDayEntries;
  }

  /**
   * Whether a daily rule is limited to certain days
   * @private
   */
  _hasDayFilters(rule) {
    return (
      list(rule.byMonth).length > 0 ||
      list(rule.byMonthDay).length > 0 ||
      list(rule.byDay).length > 0
    );
  }

  /**
   * Whether a calendar day passes a daily rule's BYMONTH, BYMONTHDAY and
   * BYDAY parts. Ordinals on BYDAY have no meaning for a daily rule and
   * are ignored.
   * @param {Date} day - The day, as a UTC midnight
   * @param {Object} rule - Parsed recurrence rule
   * @returns {boolean}
   * @private
   */
  _matchesDayFilters(day, rule) {
    const byMonth = list(rule.byMonth);
    if (byMonth.length > 0 && !byMonth.includes(day.getUTCMonth() + 1)) {
      return false;
    }
    const byMonthDay = list(rule.byMonthDay);
    if (byMonthDay.length > 0) {
      const date = day.getUTCDate();
      const monthLength = daysInMonth(day.getUTCFullYear(), day.getUTCMonth());
      if (!byMonthDay.includes(date) && !byMonthDay.includes(date - monthLength - 1)) {
        return false;
      }
    }
    const byDay = this._byDayEntries(rule);
    return byDay.length === 0 || byDay.some(entry => entry.weekday === day.getUTCDay());
  }

  /**
   * DTSTART's month and day in the recurrence zone, which a rule without
   * BYMONTHDAY or BYDAY recurs on
   * @private
   */
  _anchor(start, timezone) {
    const date = this._recurrenceDate(start, timezone);
    return { month: date.getMonth(), day: date.getDate() };
  }

  /**
   * Set date to Nth weekday of month
   * @param {Date} date - Date to modify
   * @param {string} weekday - Weekday code (e.g., 'MO'; an ordinal prefix is ignored)
   * @param {number} nth - Occurrence within the month (positive from the start, negative from the end)
   * @throws {RangeError} If the weekday code is not one of SU, MO, TU, WE, TH, FR, SA
   */
  setToNthWeekdayOfMonth(date, weekday, nth) {
    // Weekday searches step until getDay() equals the target, so a code
    // that does not name a weekday is refused rather than searched for
    const parsed = RRuleParser.parseByDayToken(weekday);
    if (!parsed) {
      throw new RangeError(this._invalidWeekdayMessage(weekday));
    }
    const targetDay = WEEKDAYS[parsed.weekday];
    date.setDate(1); // Start at first of month

    // Find first occurrence (at most six days away)
    for (let i = 0; i < 7 && date.getDay() !== targetDay; i++) {
      date.setDate(date.getDate() + 1);
    }

    if (nth > 0) {
      // Nth occurrence from start
      date.setDate(date.getDate() + 7 * (nth - 1));
    } else {
      // Nth occurrence from end
      const lastDay = new Date(Date.UTC(date.getFullYear(), date.getMonth() + 1, 0)).getUTCDate();

      // Find last occurrence
      const temp = this._recurrenceDate(date, date.timezone);
      temp.setDate(lastDay);
      for (let i = 0; i < 7 && temp.getDay() !== targetDay; i++) {
        temp.setDate(temp.getDate() - 1);
      }

      // Move back nth weeks
      temp.setDate(temp.getDate() + 7 * (nth + 1));
      date.setTime(temp.getTime());
    }
  }

  /**
   * @private
   */
  _invalidWeekdayMessage(weekday) {
    const shown =
      weekday && typeof weekday === 'object' ? JSON.stringify(weekday) : String(weekday);
    return `RecurrenceEngineV2: BYDAY value "${shown}" does not name a weekday (SU, MO, TU, WE, TH, FR, SA)`;
  }

  /**
   * Find DST transitions in date range
   */
  findDSTTransitions(start, end, timezone) {
    const transitions = [];
    const scan = { cursor: new Date(start), lastOffset: 0 };
    scan.lastOffset = this.tzManager.getTimezoneOffset(scan.cursor, timezone);
    this._scanDSTTransitions(scan, transitions, new Date(end).getTime(), timezone);
    return transitions;
  }

  /**
   * Walk the scan cursor one day at a time up to untilMs, appending each
   * offset change. The cursor and last offset persist in `scan`, so the
   * walk can be resumed later on the same day grid.
   * @param {{ cursor: Date, lastOffset: number }} scan - Resumable scan position (mutated)
   * @param {Array} transitions - Transition list to append to
   * @param {number} untilMs - Scan through this timestamp (inclusive)
   * @param {string} timezone - Timezone to probe
   * @private
   */
  _scanDSTTransitions(scan, transitions, untilMs, timezone) {
    while (scan.cursor.getTime() <= untilMs) {
      const offset = this.tzManager.getTimezoneOffset(scan.cursor, timezone);

      if (offset !== scan.lastOffset) {
        transitions.push({
          date: new Date(scan.cursor),
          oldOffset: scan.lastOffset,
          newOffset: offset,
          type: offset < scan.lastOffset ? 'spring-forward' : 'fall-back'
        });
      }

      scan.lastOffset = offset;
      scan.cursor.setDate(scan.cursor.getDate() + 1);
    }
  }

  /**
   * Adjust occurrence for DST transitions
   */
  adjustForDST(start, end, timezone, transitions) {
    for (const transition of transitions) {
      if (start >= transition.date) {
        const offsetDiff = transition.oldOffset - transition.newOffset;

        // Spring forward: skip the "lost" hour
        if (transition.type === 'spring-forward') {
          const lostHourStart = new Date(transition.date);
          lostHourStart.setHours(2); // Typical transition time
          const lostHourEnd = new Date(lostHourStart);
          lostHourEnd.setHours(3);

          if (start >= lostHourStart && start < lostHourEnd) {
            start.setHours(start.getHours() + 1);
            end.setHours(end.getHours() + 1);
          }
        }
        // Fall back: handle the "repeated" hour
        else if (transition.type === 'fall-back') {
          // Maintain wall clock time
          start.setMinutes(start.getMinutes() - offsetDiff);
          end.setMinutes(end.getMinutes() - offsetDiff);
        }
      }
    }

    return { start, end };
  }

  /**
   * Add or update a modified instance
   */
  addModifiedInstance(eventId, occurrenceDate, modifications) {
    if (!this.modifiedInstances.has(eventId)) {
      this.modifiedInstances.set(eventId, new Map());
    }

    const dateKey = new Date(occurrenceDate).getTime();
    this.modifiedInstances.get(eventId).delete(dateKey);
    this.modifiedInstances.get(eventId).set(dateKey, {
      ...modifications,
      modifiedAt: new Date()
    });

    // Clear cache for this event
    this.clearEventCache(eventId);
  }

  /**
   * Get modified instance data
   */
  getModifiedInstance(eventId, occurrenceDate, timezone) {
    if (!this.modifiedInstances.has(eventId)) {
      return null;
    }

    return this._getDateEntry(this.modifiedInstances.get(eventId), occurrenceDate, timezone);
  }

  /**
   * Add exception with reason
   */
  addException(eventId, date, reason = 'Cancelled') {
    if (!this.exceptionStore.has(eventId)) {
      this.exceptionStore.set(eventId, new Map());
    }

    const dateKey = new Date(date).getTime();
    this.exceptionStore.get(eventId).delete(dateKey);
    this.exceptionStore.get(eventId).set(dateKey, reason);

    // Clear cache
    this.clearEventCache(eventId);
  }

  /**
   * Check if date is an exception
   */
  isException(eventId, date, rule, timezone) {
    const dateKey = this.getDateKey(date, timezone);

    // Check enhanced exceptions
    if (this.exceptionStore.has(eventId)) {
      if (this._getDateEntry(this.exceptionStore.get(eventId), date, timezone) !== undefined) {
        return true;
      }
    }

    // Check rule exceptions
    if (rule && rule.exceptions) {
      return rule.exceptions.some(ex => {
        const exDate = ex instanceof Date ? ex : new Date(ex.date || ex);
        return this.getDateKey(exDate, timezone) === dateKey;
      });
    }

    return false;
  }

  /**
   * Get exception reason
   */
  getExceptionReason(eventId, date, timezone) {
    if (!this.exceptionStore.has(eventId)) {
      return 'Cancelled';
    }

    return this._getDateEntry(this.exceptionStore.get(eventId), date, timezone) || 'Cancelled';
  }

  /** Resolve stored instance dates in the querying event's zone. @private */
  _getDateEntry(entries, date, timezone) {
    const day = this.getDateKey(date, timezone);
    let result;
    for (const [timestamp, value] of entries) {
      if (this.getDateKey(new Date(timestamp), timezone) === day) {
        result = value;
      }
    }
    return result;
  }

  /**
   * Create date key for indexing
   */
  getDateKey(date, timezone) {
    const d = this._recurrenceDate(date, timezone);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  /**
   * Create cache key
   *
   * When given the event itself the key also covers everything the
   * expansion depends on (DTSTART, end, recurrence rule), so a series that
   * is updated, replaced or re-added under the same id can never be served
   * a stale expansion. Keys always start with `<eventId>_`, which is what
   * {@link RecurrenceEngineV2#clearEventCache} matches on.
   * @param {import('./Event.js').Event|string} event - Recurring event, or just its id
   * @param {Date} start - Start of expansion range
   * @param {Date} end - End of expansion range
   * @param {Object} options - Expansion options
   * @returns {string} Cache key
   */
  getCacheKey(event, start, end, options) {
    const eventId = typeof event === 'string' ? event : event.id;
    const key = `${eventId}_${start.getTime()}_${end.getTime()}_${JSON.stringify(options)}`;
    if (typeof event === 'string') {
      return key;
    }
    const startMs = new Date(event.start).getTime();
    const endMs = new Date(event.end).getTime();
    return `${key}|${startMs}|${endMs}|${event.timeZone || 'UTC'}|${this._ruleFingerprint(event.recurrenceRule)}`;
  }

  /**
   * Stable text form of a recurrence rule for cache keys. A rule that
   * cannot be serialised gets a unique fingerprint, i.e. is never cached.
   * @param {string|Object} rule - RRULE string or rule object
   * @returns {string} Fingerprint
   * @private
   */
  _ruleFingerprint(rule) {
    if (typeof rule === 'string') {
      return rule;
    }
    try {
      return JSON.stringify(rule);
    } catch {
      return `uncacheable:${Date.now()}:${Math.random()}`;
    }
  }

  /**
   * Cache occurrences
   */
  cacheOccurrences(key, occurrences) {
    this.occurrenceCache.set(key, this.cloneOccurrences(occurrences));

    // LRU eviction
    if (this.occurrenceCache.size > this.cacheSize) {
      const firstKey = this.occurrenceCache.keys().next().value;
      this.occurrenceCache.delete(firstKey);
    }
  }

  /**
   * Clone occurrence results before returning or caching.
   */
  cloneOccurrences(occurrences) {
    return occurrences.map(occurrence => this.cloneOccurrence(occurrence));
  }

  /**
   * Clone a single occurrence, copying its Date and array fields.
   * @param {import('../types.js').ExpandedOccurrence} occurrence - Occurrence to clone
   * @returns {import('../types.js').ExpandedOccurrence} Independent copy
   */
  cloneOccurrence(occurrence) {
    return {
      ...occurrence,
      start: occurrence.start ? new Date(occurrence.start) : occurrence.start,
      end: occurrence.end ? new Date(occurrence.end) : occurrence.end,
      startUTC: occurrence.startUTC ? new Date(occurrence.startUTC) : occurrence.startUTC,
      endUTC: occurrence.endUTC ? new Date(occurrence.endUTC) : occurrence.endUTC,
      originalStart: occurrence.originalStart
        ? new Date(occurrence.originalStart)
        : occurrence.originalStart,
      categories: Array.isArray(occurrence.categories)
        ? [...occurrence.categories]
        : occurrence.categories
    };
  }

  /**
   * Clear cache for specific event
   */
  clearEventCache(eventId) {
    for (const key of this.occurrenceCache.keys()) {
      if (key.startsWith(`${eventId}_`)) {
        this.occurrenceCache.delete(key);
      }
    }
  }

  /**
   * Create occurrence object
   */
  createOccurrence(event, start, end) {
    return {
      id: event.id,
      title: event.title,
      start,
      end,
      allDay: event.allDay,
      description: event.description,
      location: event.location,
      categories: event.categories,
      timezone: event.timeZone,
      isRecurring: false
    };
  }
}

export default RecurrenceEngineV2;
