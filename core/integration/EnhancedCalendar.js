/**
 * EnhancedCalendar - Integration of advanced search and recurrence features
 * Demonstrates how to use the new scalable components
 */

import { Calendar } from '../calendar/Calendar.js';
import { SearchWorkerManager } from '../search/SearchWorkerManager.js';
import { RecurrenceEngineV2 } from '../events/RecurrenceEngineV2.js';
import { seriesAnchor, toInstant, toWallClockOccurrence } from '../events/recurrenceBridge.js';

/**
 * @extends {Calendar<import('../types.js').EnhancedCalendarOccurrence>}
 */
export class EnhancedCalendar extends Calendar {
  /**
   * @param {import('../types.js').CalendarConfig} [config={}] - Configuration options
   */
  constructor(config = {}) {
    super(config);

    // Initialize enhanced components
    this.searchManager = new SearchWorkerManager(this.eventStore);
    this.recurrenceEngine = new RecurrenceEngineV2();

    // Performance monitoring
    this.performanceMetrics = {
      searchTime: [],
      expansionTime: [],
      renderTime: []
    };

    // Setup event listeners for real-time indexing
    this.setupRealtimeIndexing();

    // The enhanced engine keeps its own expansion cache, so drop the entries
    // of every series the store changes
    this._unsubscribeCacheInvalidation = this.eventStore.subscribe(change =>
      this._invalidateOccurrenceCache(change)
    );
  }

  /**
   * Invalidate the enhanced engine's cached expansions for a store change
   * @param {import('../types.js').EventStoreChange} change - Store change
   * @private
   */
  _invalidateOccurrenceCache(change) {
    const engine = this.recurrenceEngine;
    if (!engine || !change) {
      return;
    }
    switch (change.type) {
      case 'add':
      case 'update':
      case 'remove':
        if (change.event) {
          engine.clearEventCache(change.event.id);
        }
        break;
      case 'batch':
        for (const entry of change.changes || []) {
          this._invalidateOccurrenceCache(entry);
        }
        break;
      default:
        engine.occurrenceCache.clear();
    }
  }

  /**
   * Enhanced search with worker support
   */
  async search(query, options = {}) {
    const startTime = performance.now();

    try {
      // Use enhanced search manager
      const results = await this.searchManager.search(query, {
        fields: options.fields || ['title', 'description', 'location', 'category'],
        fuzzy: options.fuzzy !== false,
        limit: options.limit || 50,
        prefixMatch: options.autocomplete || false,
        ...options
      });

      const endTime = performance.now();
      this.recordMetric('searchTime', endTime - startTime);

      // Transform results to match expected format
      return results.map(r => r.event);
    } catch (error) {
      console.error('Search error:', error);
      // Fallback to basic search
      return super.search ? super.search(query, options) : [];
    }
  }

  /**
   * Get events with enhanced recurrence expansion
   *
   * Regular events overlapping the range are returned as stored. Every
   * recurring series in the store is expanded with this calendar's
   * RecurrenceEngineV2 (so instance modifications and cancellations apply),
   * including series that started before the range. Occurrences are the
   * engine's plain occurrence objects, with the id `<masterId>_<startMs>`
   * (see `Event.occurrenceId`), `recurringEventId`, `isOccurrence: true` and
   * `occurrenceStart`.
   * @param {Date|string|number} startDate - Start of the range
   * @param {Date|string|number} endDate - End of the range
   * @param {import('../types.js').EnhancedRangeOptions|string} [options={}] - Expansion options, or a timezone as in Calendar
   * @returns {(import('../events/Event.js').Event|import('../types.js').EnhancedCalendarOccurrence)[]}
   */
  getEventsInRange(startDate, endDate, options = {}) {
    if (typeof options === 'string') {
      options = { timezone: options };
    }
    const startTime = performance.now();
    const rangeStart = new Date(startDate);
    const rangeEnd = new Date(endDate);

    // Recurring masters are represented by their occurrences below
    const regularEvents = this.eventStore
      .getEventsInRange(rangeStart, rangeEnd, false, options.timezone)
      .filter(event => !event.recurring);

    // A series that started before the range can still occur inside it, so
    // every recurring series is a candidate; the engine selects by range.
    const recurringEvents = this.eventStore.queryEvents({ recurring: true });

    // Expand recurring events with enhanced engine
    const expandedOccurrences = [];

    // The range is wall clock in the query timezone, as it is for the
    // regular events above; the engine works on instants
    const queryTimezone = options.timezone || this.eventStore.defaultTimezone;
    const rangeStartUTC = toInstant(rangeStart, queryTimezone);
    const rangeEndUTC = toInstant(rangeEnd, queryTimezone);

    for (const event of recurringEvents) {
      // Look back one event duration so occurrences that began before the
      // range but overlap it are found
      const anchor = seriesAnchor(event);
      const timezone = options.timezone || event.timeZone;
      const duration = Math.max(0, anchor.end - anchor.start);
      const expandStart = new Date(rangeStartUTC.getTime() - duration);
      const occurrences = this.recurrenceEngine.expandEvent(anchor, expandStart, rangeEndUTC, {
        maxOccurrences: options.maxOccurrences || RecurrenceEngineV2.MAX_OCCURRENCES_HARD_LIMIT,
        includeModified: options.includeModified !== false,
        includeCancelled: options.includeCancelled || false,
        timezone,
        handleDST: options.handleDST !== false
      });

      for (const occurrence of occurrences) {
        if (occurrence.end < rangeStartUTC || occurrence.start > rangeEndUTC) {
          continue;
        }
        const wallClock = toWallClockOccurrence(occurrence, event, timezone);
        expandedOccurrences.push({
          ...wallClock,
          isOccurrence: true,
          occurrenceStart: new Date(wallClock.start)
        });
      }
    }

    const endTime = performance.now();
    this.recordMetric('expansionTime', endTime - startTime);

    // Combine and sort
    const allEventsInRange = [...regularEvents, ...expandedOccurrences];
    allEventsInRange.sort((a, b) => a.start - b.start);

    return allEventsInRange;
  }

  /**
   * Modify a single occurrence of a recurring event
   */
  modifyOccurrence(eventId, occurrenceDate, modifications) {
    this._storeModification(eventId, occurrenceDate, modifications);

    // Emit change event
    this._emit('occurrenceModified', {
      eventId,
      occurrenceDate,
      modifications
    });
  }

  /**
   * Cancel a single occurrence of a recurring event
   */
  cancelOccurrence(eventId, occurrenceDate, reason = 'Cancelled') {
    // Add exception
    this.recurrenceEngine.addException(
      eventId,
      this._occurrenceInstant(occurrenceDate, this._seriesTimezone(eventId)),
      reason
    );

    // Emit change event
    this._emit('occurrenceCancelled', {
      eventId,
      occurrenceDate,
      reason
    });
  }

  /**
   * Lazily iterate the occurrences of an event through the enhanced
   * engine, so occurrences changed with modifyOccurrence or cancelled with
   * cancelOccurrence are reflected. Same semantics as
   * Calendar#iterateOccurrences.
   * @param {string} eventId - The event ID
   * @param {import('../types.js').ExpandedOccurrenceIteratorOptions} [options={}] - Window and expansion options
   * @returns {Generator<import('../types.js').ExpandedOccurrence, void, undefined>} Occurrences in chronological order
   * @throws {Error} If no event with the ID exists
   */
  iterateOccurrences(eventId, options = {}) {
    // Resolve the event and validate the window now, not on the first pull
    const query = this._occurrenceQuery(eventId, options);
    const occurrences = this.recurrenceEngine.iterateOccurrences(query.anchor, query.options);
    return (function* wallClockOccurrences() {
      for (const occurrence of occurrences) {
        yield toWallClockOccurrence(occurrence, query.event, query.options.timezone);
      }
    })();
  }

  /**
   * First occurrence of an event after an instant through the enhanced
   * engine, or null. Same semantics as Calendar#getNextOccurrence.
   * @param {string} eventId - The event ID
   * @param {Date|number} [after=null] - Instant to search from (defaults to the series start)
   * @param {import('../types.js').ExpandedOccurrenceIteratorOptions} [options={}] - Further options
   * @returns {import('../types.js').ExpandedOccurrence|null} The next occurrence, or null
   * @throws {Error} If no event with the ID exists
   */
  getNextOccurrence(eventId, after = null, options = {}) {
    const query = this._occurrenceQuery(eventId, options);
    const occurrence = this.recurrenceEngine.nextOccurrence(query.anchor, after, query.options);
    return occurrence && toWallClockOccurrence(occurrence, query.event, query.options.timezone);
  }

  /**
   * The first `count` occurrences of an event through the enhanced
   * engine. Same semantics as Calendar#takeOccurrences.
   * @param {string} eventId - The event ID
   * @param {number} count - Maximum number of occurrences to return
   * @param {import('../types.js').ExpandedOccurrenceIteratorOptions} [options={}] - Window and expansion options
   * @returns {import('../types.js').ExpandedOccurrence[]} Up to `count` occurrences in chronological order
   * @throws {Error} If no event with the ID exists
   */
  takeOccurrences(eventId, count, options = {}) {
    const query = this._occurrenceQuery(eventId, options);
    return this.recurrenceEngine
      .takeOccurrences(query.anchor, count, query.options)
      .map(occurrence => toWallClockOccurrence(occurrence, query.event, query.options.timezone));
  }

  /**
   * Resolve an occurrence query to the stored event and its options, with
   * the timezone defaulted as getEventsInRange does
   * @private
   */
  _occurrenceQuery(eventId, options) {
    const event = this.eventStore.getEvent(eventId);
    if (!event) {
      throw new Error(`Event with id ${eventId} not found`);
    }
    return {
      event,
      // The engine works on instants; results are converted back per occurrence
      anchor: seriesAnchor(event),
      options: { ...options, timezone: options.timezone || event.timeZone }
    };
  }

  /**
   * Store an instance modification. The engine keys and applies
   * modifications as instants; callers pass wall-clock dates like the ones
   * the calendar hands out.
   * @private
   */
  _storeModification(eventId, occurrenceDate, modifications) {
    const stored = { ...modifications };
    const timezone = this._seriesTimezone(eventId);
    for (const field of ['start', 'end']) {
      if (stored[field] !== undefined && stored[field] !== null) {
        stored[field] = this._occurrenceInstant(stored[field], timezone);
      }
    }
    this.recurrenceEngine.addModifiedInstance(
      eventId,
      this._occurrenceInstant(occurrenceDate, timezone),
      stored
    );
  }

  /**
   * Zone a stored series is expanded in, or undefined for an unknown id
   * @private
   */
  _seriesTimezone(eventId) {
    const event = this.eventStore.getEvent(eventId);
    return event ? event.timeZone : undefined;
  }

  /**
   * Instant for a wall-clock occurrence date of a series
   * @private
   */
  _occurrenceInstant(date, timezone) {
    return timezone ? toInstant(date, timezone) : new Date(date);
  }

  /**
   * Bulk operations for recurring events
   */
  async bulkModifyOccurrences(eventId, dateRange, modifications) {
    const event = this.eventStore.getEvent(eventId);
    if (!event || !event.recurring) {
      throw new Error('Event not found or not recurring');
    }

    // Get all occurrences in range (a wall-clock range in the event's zone)
    const occurrences = this.recurrenceEngine.expandEvent(
      seriesAnchor(event),
      toInstant(dateRange.start, event.timeZone),
      toInstant(dateRange.end, event.timeZone),
      { maxOccurrences: RecurrenceEngineV2.MAX_OCCURRENCES_HARD_LIMIT }
    );

    // Apply modifications to each
    for (const occurrence of occurrences) {
      this._storeModification(
        eventId,
        toWallClockOccurrence(occurrence, event, event.timeZone).start,
        modifications
      );
    }

    // Emit bulk change event
    this._emit('occurrencesBulkModified', {
      eventId,
      count: occurrences.length,
      modifications
    });
  }

  /**
   * Advanced search with filters and recurrence awareness
   */
  async advancedSearch(query, filters = {}, options = {}) {
    // First get search results
    const searchResults = await this.search(query, options);

    // Apply additional filters
    let filtered = searchResults;

    // Date range filter with recurrence expansion
    if (filters.dateRange) {
      const expandedEvents = await this.getEventsInRange(
        filters.dateRange.start,
        filters.dateRange.end,
        { includeModified: true }
      );

      const expandedIds = new Set(expandedEvents.map(e => e.recurringEventId || e.id));

      filtered = filtered.filter(e => expandedIds.has(e.id));
    }

    // Category filter
    if (filters.categories && filters.categories.length > 0) {
      const categorySet = new Set(filters.categories);
      filtered = filtered.filter(e => e.categories && e.categories.some(c => categorySet.has(c)));
    }

    // Status filter
    if (filters.status) {
      filtered = filtered.filter(e => e.status === filters.status);
    }

    // Modified only filter
    if (filters.modifiedOnly) {
      filtered = filtered.filter(e => {
        const modifications = this.recurrenceEngine.modifiedInstances.get(e.id);
        return modifications && modifications.size > 0;
      });
    }

    return filtered;
  }

  /**
   * Setup real-time indexing for search
   */
  setupRealtimeIndexing() {
    // Batch re-indexing to avoid rebuilding the index repeatedly for rapid event changes.
    let reindexTimeout = null;
    const scheduleReindex = () => {
      if (reindexTimeout) {
        clearTimeout(reindexTimeout);
      }
      reindexTimeout = setTimeout(() => {
        this.searchManager.indexEvents();
      }, 100);
    };

    // Store cleanup handle so timers are cleared on destroy.
    this._clearReindexTimeout = () => {
      if (reindexTimeout) {
        clearTimeout(reindexTimeout);
        reindexTimeout = null;
      }
    };

    this.on('eventAdd', scheduleReindex);
    this.on('eventUpdate', scheduleReindex);
    this.on('eventRemove', scheduleReindex);
    this.on('eventsSet', scheduleReindex);
    this.on('eventStoreChange', change => {
      if (change?.type === 'batch') {
        scheduleReindex();
      }
    });
  }

  /**
   * Get search suggestions (autocomplete)
   */
  async getSuggestions(partial, field = 'title') {
    if (partial.length < 2) {
      return [];
    }

    // Use search with prefix matching
    const results = await this.searchManager.search(partial, {
      fields: [field],
      prefixMatch: true,
      limit: 10
    });

    // Extract unique values
    const suggestions = new Set();
    for (const result of results) {
      const value = result.event[field];
      if (value) {
        suggestions.add(value);
      }
    }

    return Array.from(suggestions);
  }

  /**
   * Performance monitoring
   */
  recordMetric(type, value) {
    this.performanceMetrics[type].push(value);

    // Keep only last 100 measurements
    if (this.performanceMetrics[type].length > 100) {
      this.performanceMetrics[type].shift();
    }
  }

  /**
   * Get performance statistics
   */
  getPerformanceStats() {
    const stats = {};

    for (const [metric, values] of Object.entries(this.performanceMetrics)) {
      if (values.length === 0) {
        stats[metric] = { avg: 0, min: 0, max: 0, p95: 0 };
        continue;
      }

      const sorted = [...values].sort((a, b) => a - b);
      const sum = sorted.reduce((a, b) => a + b, 0);

      stats[metric] = {
        avg: sum / sorted.length,
        min: sorted[0],
        max: sorted[sorted.length - 1],
        p95: sorted[Math.floor(sorted.length * 0.95)]
      };
    }

    return stats;
  }

  /**
   * Export calendar with recurrence data
   */
  exportWithRecurrence(format = 'json') {
    const data = {
      events: this.eventStore.getAllEvents(),
      modifiedInstances: {},
      exceptions: {}
    };

    // Include modified instances
    for (const [eventId, modifications] of this.recurrenceEngine.modifiedInstances) {
      data.modifiedInstances[eventId] = Array.from(modifications.entries());
    }

    // Include exceptions
    for (const [eventId, exceptions] of this.recurrenceEngine.exceptionStore) {
      data.exceptions[eventId] = Array.from(exceptions.entries());
    }

    if (format === 'json') {
      return JSON.stringify(data, null, 2);
    }

    // Could add ICS export here
    return data;
  }

  /**
   * Import calendar with recurrence data
   */
  importWithRecurrence(data, format = 'json') {
    if (format === 'json') {
      const parsed = typeof data === 'string' ? JSON.parse(data) : data;

      // Import events
      for (const event of parsed.events) {
        this.addEvent(event);
      }

      // Import modified instances
      if (parsed.modifiedInstances) {
        for (const [eventId, modifications] of Object.entries(parsed.modifiedInstances)) {
          for (const [dateKey, mods] of modifications) {
            this.recurrenceEngine.addModifiedInstance(eventId, new Date(dateKey), mods);
          }
        }
      }

      // Import exceptions
      if (parsed.exceptions) {
        for (const [eventId, exceptions] of Object.entries(parsed.exceptions)) {
          for (const [dateKey, reason] of exceptions) {
            this.recurrenceEngine.addException(eventId, new Date(dateKey), reason);
          }
        }
      }
    }
  }

  /**
   * Clean up resources
   */
  destroy() {
    if (typeof this._clearReindexTimeout === 'function') {
      this._clearReindexTimeout();
      this._clearReindexTimeout = null;
    }
    if (typeof this._unsubscribeCacheInvalidation === 'function') {
      this._unsubscribeCacheInvalidation();
      this._unsubscribeCacheInvalidation = null;
    }

    // Clean up worker
    if (this.searchManager) {
      this.searchManager.destroy();
    }

    // Clear caches
    if (this.recurrenceEngine) {
      this.recurrenceEngine.occurrenceCache.clear();
    }

    // Call parent destroy if exists
    if (super.destroy) {
      super.destroy();
    }
  }
}

// Usage Example
export function createEnhancedCalendar(config) {
  const calendar = new EnhancedCalendar(config);

  // Example: Add a complex recurring event
  calendar.addEvent({
    id: 'meeting-1',
    title: 'Weekly Team Standup',
    start: new Date('2024-01-01T10:00:00'),
    end: new Date('2024-01-01T10:30:00'),
    recurring: true,
    recurrenceRule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20241231T235959Z',
    timeZone: 'America/New_York',
    categories: ['meetings', 'team']
  });

  // Example: Modify a single occurrence
  calendar.modifyOccurrence('meeting-1', new Date('2024-01-08T10:00:00'), {
    title: 'Extended Team Standup - Sprint Planning',
    end: new Date('2024-01-08T11:30:00'),
    location: 'Conference Room A'
  });

  // Example: Cancel an occurrence
  calendar.cancelOccurrence('meeting-1', new Date('2024-01-15T10:00:00'), 'Public Holiday');

  // Example: Advanced search
  return calendar;
}

export default EnhancedCalendar;
