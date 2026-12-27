/**
 * Recurring series expanded through Calendar, EventStore, EnhancedCalendar
 * and the ICS export keep their wall-clock time in the event zone across DST
 * changes, whatever zone the host runs in.
 *
 * The parent process replays the same assertions on several host zones. The
 * expected instants come from Intl directly, not from the library.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Calendar } from '../../core/calendar/Calendar.js';
import { EnhancedCalendar } from '../../core/integration/EnhancedCalendar.js';
import { ICSHandler } from '../../core/ics/ICSHandler.js';

const hosts = [
    'UTC',
    'America/New_York',
    'Europe/London',
    'Australia/Sydney',
    'Asia/Kolkata',
    'America/Los_Angeles'
];
// Event zones for the wall-clock checks. UTC is covered on its own below:
// an event in UTC carries instants rather than a wall clock.
const zones = [...hosts.filter(host => host !== 'UTC'), 'Australia/Lord_Howe'];
const file = fileURLToPath(import.meta.url);

if (process.argv[2] !== '--assert') {
    for (const host of hosts) {
        const result = spawnSync(process.execPath, [file, '--assert'], {
            env: { ...process.env, TZ: host },
            encoding: 'utf8',
            timeout: 120000,
            maxBuffer: 16 * 1024 * 1024
        });
        assert.ifError(result.error);
        assert.equal(result.status, 0, `${host}: ${result.stderr}\n${result.stdout}`);
        process.stdout.write(result.stdout);
    }
    console.log('✅ Stored series keep their wall clock across DST on every host');
} else {
    const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
    let checks = 0;

    /** The instant at which `zone` reads the given wall clock (Intl only). */
    function zonedInstant(zone, year, month, day, hour, minute) {
        const format = new Intl.DateTimeFormat('en-CA', {
            timeZone: zone,
            hourCycle: 'h23',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });
        const target = Date.UTC(year, month, day, hour, minute);
        let guess = target;
        for (let i = 0; i < 4; i++) {
            const parts = {};
            for (const part of format.formatToParts(new Date(guess))) {
                parts[part.type] = Number(part.value);
            }
            const shown = Date.UTC(
                parts.year,
                parts.month - 1,
                parts.day,
                parts.hour,
                parts.minute,
                parts.second
            );
            guess -= shown - target;
        }
        return guess;
    }

    /** Calendar days from a to b, read from the dates' local fields. */
    const dayNumber = date =>
        Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);

    const rangeStart = new Date(2025, 0, 1);
    const rangeEnd = new Date(2025, 11, 31, 23, 59, 59);

    // Expected local dates, counted on the calendar without the library:
    // every day from Monday 6 January to 31 December 2025 that the rule names
    const calendarDays = [];
    for (let ms = Date.UTC(2025, 0, 6); ms <= Date.UTC(2025, 11, 31); ms += 86400000) {
        calendarDays.push(new Date(ms));
    }
    const rules = [
        { rule: 'FREQ=DAILY', days: calendarDays },
        {
            rule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR',
            days: calendarDays.filter(day => [1, 3, 5].includes(day.getUTCDay()))
        },
        {
            rule: 'FREQ=MONTHLY;BYMONTHDAY=6',
            days: calendarDays.filter(day => day.getUTCDate() === 6)
        }
    ];

    for (const zone of zones) {
        for (const { rule, days } of rules) {
            const count = days.length;
            const label = `${host} host, ${zone} event, ${rule}`;
            const calendar = new Calendar({ timeZone: zone });
            calendar.addEvent({
                id: 'series',
                title: 'Series',
                start: new Date(2025, 0, 6, 9, 0),
                end: new Date(2025, 0, 6, 9, 45),
                timeZone: zone,
                recurring: true,
                recurrenceRule: rule
            });

            const occurrences = calendar.getEventsInRange(rangeStart, rangeEnd);
            assert.equal(occurrences.length, count, `${label}: occurrence count`);

            assert.deepEqual(
                occurrences.map(occurrence => dayNumber(occurrence.start)),
                days.map(day => Math.round(day.getTime() / 86400000)),
                `${label}: occurrence days`
            );

            for (const occurrence of occurrences) {
                const { start, end } = occurrence;
                const at = `${label} on ${start.toDateString()}`;

                // Wall clock in the event zone never moves
                assert.equal(start.getHours(), 9, `${at}: start hour`);
                assert.equal(start.getMinutes(), 0, `${at}: start minute`);
                assert.equal(end.getHours(), 9, `${at}: end hour`);
                assert.equal(end.getMinutes(), 45, `${at}: end minute`);

                // The instant is the one the zone reads as that wall clock
                const expected = zonedInstant(
                    zone,
                    start.getFullYear(),
                    start.getMonth(),
                    start.getDate(),
                    9,
                    0
                );
                assert.equal(occurrence.startUTC.getTime(), expected, `${at}: start instant`);
                assert.equal(
                    occurrence.endUTC.getTime(),
                    expected + 45 * 60000,
                    `${at}: end instant`
                );

                assert.equal(occurrence.id, `series_${start.getTime()}`, `${at}: occurrence id`);
                assert.equal(occurrence.recurringEventId, 'series', `${at}: master id`);
                checks += 8;
            }

            // Occurrence ids resolve back to the same occurrence
            for (const occurrence of [occurrences[0], occurrences[70 % count], occurrences.at(-1)]) {
                const resolved = calendar.getOccurrence(occurrence.id);
                assert.ok(resolved, `${label}: getOccurrence(${occurrence.id})`);
                assert.equal(resolved.start.getTime(), occurrence.start.getTime());
                assert.equal(resolved.startUTC.getTime(), occurrence.startUTC.getTime());
                checks += 3;
            }

            // Lazy iteration returns the same series in the same form
            const taken = calendar.takeOccurrences('series', count, {
                before: occurrences.at(-1).endUTC
            });
            assert.equal(taken.length, count, `${label}: takeOccurrences count`);
            taken.forEach((occurrence, i) => {
                assert.equal(
                    occurrence.start.getTime(),
                    occurrences[i].start.getTime(),
                    `${label}: lazy start ${i}`
                );
                assert.equal(
                    occurrence.startUTC.getTime(),
                    occurrences[i].startUTC.getTime(),
                    `${label}: lazy instant ${i}`
                );
                assert.equal(occurrence.id, occurrences[i].id, `${label}: lazy id ${i}`);
                checks += 3;
            });

            // `after` is an instant: the occurrence that starts then is skipped
            const pivot = occurrences[Math.min(80, count - 2)];
            const following = calendar.getNextOccurrence('series', pivot.startUTC);
            assert.equal(
                following.startUTC.getTime(),
                occurrences[occurrences.indexOf(pivot) + 1].startUTC.getTime(),
                `${label}: getNextOccurrence after an instant`
            );
            const same = calendar.getNextOccurrence('series', pivot.startUTC, { inclusive: true });
            assert.equal(same.id, pivot.id, `${label}: inclusive getNextOccurrence`);
            checks += 3;

            // Day queries place each occurrence on its own day, once
            for (const occurrence of [occurrences[0], occurrences[70 % count], occurrences.at(-1)]) {
                const onDay = calendar
                    .getEventsForDate(occurrence.start)
                    .filter(event => event.recurringEventId === 'series');
                assert.equal(onDay.length, 1, `${label}: one occurrence on its day`);
                assert.equal(onDay[0].id, occurrence.id);
                checks += 2;
            }

            calendar.destroy();
        }
    }

    // All-day series cover exactly one calendar day each, including the 23
    // and 25 hour days of a DST change
    for (const zone of zones) {
        const label = `${host} host, ${zone} all-day series`;
        const calendar = new Calendar({ timeZone: zone });
        calendar.addEvent({
            id: 'allday',
            title: 'All day',
            start: new Date(2025, 0, 6),
            end: new Date(2025, 0, 6),
            allDay: true,
            timeZone: zone,
            recurring: true,
            recurrenceRule: 'FREQ=DAILY'
        });
        const occurrences = calendar.getEventsInRange(rangeStart, rangeEnd);
        assert.equal(occurrences.length, calendarDays.length, `${label}: count`);
        for (const occurrence of occurrences) {
            const { start, end } = occurrence;
            assert.deepEqual(
                [start.getHours(), start.getMinutes(), start.getSeconds(), start.getMilliseconds()],
                [0, 0, 0, 0],
                `${label}: starts at midnight on ${start.toDateString()}`
            );
            assert.deepEqual(
                [end.getFullYear(), end.getMonth(), end.getDate(), end.getHours(), end.getMinutes()],
                [start.getFullYear(), start.getMonth(), start.getDate(), 23, 59],
                `${label}: ends the same day on ${start.toDateString()}`
            );
            checks += 2;
        }
        const byDate = calendar.getEventsByDate(new Date(2025, 0, 6), new Date(2025, 11, 30));
        for (const [day, events] of byDate) {
            assert.equal(events.length, 1, `${label}: one occurrence on ${day}`);
            checks++;
        }
        const lazy = calendar.takeOccurrences('allday', calendarDays.length);
        lazy.forEach((occurrence, i) => {
            assert.equal(occurrence.start.getTime(), occurrences[i].start.getTime());
            assert.equal(occurrence.end.getTime(), occurrences[i].end.getTime(), `${label}: lazy end ${i}`);
            checks += 2;
        });
        calendar.destroy();
    }

    // A UTC series stays at the same UTC time through the host's own DST changes
    {
        const calendar = new Calendar({ timeZone: 'UTC' });
        calendar.addEvent({
            id: 'utc',
            title: 'UTC series',
            start: new Date(Date.UTC(2025, 0, 6, 9, 0)),
            end: new Date(Date.UTC(2025, 0, 6, 9, 45)),
            timeZone: 'UTC',
            recurring: true,
            recurrenceRule: 'FREQ=DAILY'
        });
        const occurrences = calendar.getEventsInRange(
            new Date(Date.UTC(2025, 0, 1)),
            new Date(Date.UTC(2025, 11, 31, 23, 59, 59))
        );
        assert.equal(occurrences.length, calendarDays.length, `${host}: UTC series count`);
        occurrences.forEach((occurrence, i) => {
            const expected = calendarDays[i].getTime() + 9 * 3600000;
            assert.equal(occurrence.start.getTime(), expected, `${host}: UTC series start ${i}`);
            assert.equal(occurrence.startUTC.getTime(), expected, `${host}: UTC series instant ${i}`);
            assert.equal(occurrence.id, `utc_${expected}`);
            checks += 3;
        });
        const taken = calendar.takeOccurrences('utc', 3, { after: occurrences[200].startUTC });
        assert.deepEqual(
            taken.map(occurrence => occurrence.startUTC.getTime()),
            [201, 202, 203].map(i => occurrences[i].startUTC.getTime()),
            `${host}: UTC series lazy iteration`
        );
        checks++;
        calendar.destroy();
    }

    // The reported regression: a daily 09:00 New York series checked after
    // the US spring-forward, queried through the Calendar API
    {
        const calendar = new Calendar({ timeZone: 'America/New_York' });
        calendar.addEvent({
            id: 'standup',
            title: 'Standup',
            start: new Date(2025, 2, 3, 9, 0),
            end: new Date(2025, 2, 3, 9, 30),
            timeZone: 'America/New_York',
            recurring: true,
            recurrenceRule: 'FREQ=DAILY;COUNT=40'
        });
        const after = calendar
            .getEventsInRange(new Date(2025, 2, 11), new Date(2025, 2, 14))
            .find(event => event.start.getDate() === 12);
        assert.equal(after.start.getHours(), 9, `${host}: 12 March wall clock`);
        assert.equal(after.startUTC.toISOString(), '2025-03-12T13:00:00.000Z');
        const before = calendar
            .getEventsInRange(new Date(2025, 2, 4), new Date(2025, 2, 7))
            .find(event => event.start.getDate() === 5);
        assert.equal(before.startUTC.toISOString(), '2025-03-05T14:00:00.000Z');
        checks += 3;
        calendar.destroy();
    }

    // A calendar in one zone showing a series that lives in another
    {
        const calendar = new Calendar({ timeZone: 'Europe/London' });
        calendar.addEvent({
            id: 'ny',
            title: 'New York call',
            start: new Date(2025, 2, 3, 9, 0),
            end: new Date(2025, 2, 3, 10, 0),
            timeZone: 'America/New_York',
            recurring: true,
            recurrenceRule: 'FREQ=DAILY;COUNT=40'
        });
        const occurrences = calendar.getEventsInRange(new Date(2025, 2, 1), new Date(2025, 3, 30));
        assert.equal(occurrences.length, 40, `${host}: foreign-zone series count`);
        for (const occurrence of occurrences) {
            const { start } = occurrence;
            assert.equal(start.getHours(), 9, `${host}: New York wall clock on ${start}`);
            assert.equal(
                occurrence.startUTC.getTime(),
                zonedInstant('America/New_York', 2025, start.getMonth(), start.getDate(), 9, 0)
            );
            // London reads it at 14:00, or 13:00 in the weeks the US has
            // moved its clocks and the UK has not
            const london = occurrence.getStartInTimezone('Europe/London');
            const usOnly = start >= new Date(2025, 2, 9) && start < new Date(2025, 2, 30);
            assert.equal(london.getHours(), usOnly ? 13 : 14, `${host}: London view on ${start}`);
            checks += 3;
        }
        calendar.destroy();
    }

    // EnhancedCalendar expands with its own engine and applies overrides
    {
        const calendar = new EnhancedCalendar({ timeZone: 'America/New_York' });
        calendar.addEvent({
            id: 'sync',
            title: 'Sync',
            start: new Date(2025, 2, 3, 9, 0),
            end: new Date(2025, 2, 3, 9, 30),
            timeZone: 'America/New_York',
            recurring: true,
            recurrenceRule: 'FREQ=DAILY;COUNT=40'
        });
        const range = [new Date(2025, 2, 1), new Date(2025, 3, 30)];
        const occurrences = calendar.getEventsInRange(...range);
        assert.equal(occurrences.length, 40, `${host}: enhanced count`);
        for (const occurrence of occurrences) {
            assert.equal(occurrence.start.getHours(), 9, `${host}: enhanced wall clock`);
            assert.equal(
                occurrence.startUTC.getTime(),
                zonedInstant(
                    'America/New_York',
                    2025,
                    occurrence.start.getMonth(),
                    occurrence.start.getDate(),
                    9,
                    0
                ),
                `${host}: enhanced instant on ${occurrence.start}`
            );
            assert.equal(occurrence.id, `sync_${occurrence.start.getTime()}`);
            checks += 3;
        }

        // Overrides are addressed with the dates the calendar hands out
        const cancelled = occurrences[12];
        const modified = occurrences[20];
        calendar.cancelOccurrence('sync', cancelled.start, 'Holiday');
        calendar.modifyOccurrence('sync', modified.start, {
            title: 'Sync (moved)',
            start: new Date(2025, 2, 23, 15, 0),
            end: new Date(2025, 2, 23, 15, 30)
        });
        const changed = calendar.getEventsInRange(...range);
        assert.equal(changed.length, 39, `${host}: one occurrence cancelled`);
        assert.ok(!changed.some(occurrence => occurrence.start.getTime() === cancelled.start.getTime()));
        const moved = changed.filter(occurrence => occurrence.isModified);
        assert.equal(moved.length, 1, `${host}: one occurrence modified`);
        assert.equal(moved[0].title, 'Sync (moved)');
        assert.equal(moved[0].start.getHours(), 15, `${host}: modified wall clock`);
        assert.equal(moved[0].start.getDate(), 23);
        assert.equal(
            moved[0].startUTC.getTime(),
            zonedInstant('America/New_York', 2025, 2, 23, 15, 0),
            `${host}: modified instant`
        );
        const lazy = calendar.takeOccurrences('sync', 40);
        assert.equal(lazy.length, 39, `${host}: lazy iteration honours the cancellation`);
        checks += 9;
        calendar.destroy();
    }

    // ICS export of the expanded series writes the event zone's wall clock
    {
        const calendar = new Calendar({ timeZone: 'America/New_York' });
        calendar.addEvent({
            id: 'export',
            title: 'Export',
            start: new Date(2025, 2, 3, 9, 0),
            end: new Date(2025, 2, 3, 9, 30),
            timeZone: 'America/New_York',
            recurring: true,
            recurrenceRule: 'FREQ=DAILY;COUNT=40'
        });
        const ics = new ICSHandler(calendar).export({
            expandRecurring: true,
            dateRange: { start: new Date(2025, 2, 1), end: new Date(2025, 3, 30) }
        });
        const starts = ics.match(/^DTSTART[^\r\n]*/gm) || [];
        assert.equal(starts.length, 40, `${host}: exported instances`);
        for (const line of starts) {
            assert.match(
                line,
                /^DTSTART;TZID=America\/New_York:2025\d{4}T090000$/,
                `${host}: exported ${line}`
            );
            checks++;
        }
        calendar.destroy();
    }

    console.log(`  ✅ ${host}: ${checks} checks`);
}
