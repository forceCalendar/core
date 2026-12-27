/**
 * Which days a recurrence rule selects (RFC 5545 section 3.3.10).
 *
 * Daily rules limited by BYDAY, BYMONTH and BYMONTHDAY, and monthly and
 * yearly rules expanded as day sets: several days per period, ordinals
 * such as 4TH and -1FR, negative BYMONTHDAY and BYYEARDAY, BYSETPOS, and
 * dates that do not exist in every period (the 31st, 29 February).
 *
 * Expected dates were produced with rrule.js 2.8 and checked by hand. Every
 * case runs through the Calendar range query and the lazy API, in the host
 * zone and in two fixed zones, so both the native and the zoned stepping
 * paths are covered whatever zone the tests run in.
 */

import assert from 'node:assert/strict';
import { Calendar, RecurrenceEngineV2 } from '../../core/index.js';

const CASES = [
    ['FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR', '2025-01-06', ['2025-01-06', '2025-01-07', '2025-01-08', '2025-01-09', '2025-01-10', '2025-01-13', '2025-01-14', '2025-01-15']],
    ['FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=10', '2025-01-06', ['2025-01-06', '2025-01-07', '2025-01-08', '2025-01-09', '2025-01-10', '2025-01-13', '2025-01-14', '2025-01-15', '2025-01-16', '2025-01-17']],
    ['FREQ=DAILY;INTERVAL=2;BYMONTH=1', '2025-01-01', ['2025-01-01', '2025-01-03', '2025-01-05', '2025-01-07', '2025-01-09', '2025-01-11', '2025-01-13', '2025-01-15', '2025-01-17', '2025-01-19', '2025-01-21', '2025-01-23', '2025-01-25', '2025-01-27', '2025-01-29', '2025-01-31', '2026-01-02', '2026-01-04', '2026-01-06']],
    ['FREQ=DAILY;BYMONTHDAY=-1', '2025-01-31', ['2025-01-31', '2025-02-28', '2025-03-31', '2025-04-30', '2025-05-31']],
    ['FREQ=MONTHLY', '2025-01-31', ['2025-01-31', '2025-03-31', '2025-05-31', '2025-07-31', '2025-08-31', '2025-10-31']],
    ['FREQ=MONTHLY;INTERVAL=2', '2024-12-31', ['2024-12-31', '2025-08-31', '2025-10-31', '2025-12-31', '2026-08-31']],
    ['FREQ=MONTHLY;BYMONTHDAY=-1', '2025-01-31', ['2025-01-31', '2025-02-28', '2025-03-31', '2025-04-30']],
    ['FREQ=MONTHLY;BYMONTHDAY=1,15,-1', '2025-01-01', ['2025-01-01', '2025-01-15', '2025-01-31', '2025-02-01', '2025-02-15', '2025-02-28', '2025-03-01']],
    ['FREQ=MONTHLY;BYDAY=1MO,3MO', '2025-01-06', ['2025-01-06', '2025-01-20', '2025-02-03', '2025-02-17', '2025-03-03', '2025-03-17']],
    ['FREQ=MONTHLY;BYDAY=-1FR', '2025-01-31', ['2025-01-31', '2025-02-28', '2025-03-28', '2025-04-25']],
    ['FREQ=MONTHLY;INTERVAL=2;BYDAY=TU', '2025-01-07', ['2025-01-07', '2025-01-14', '2025-01-21', '2025-01-28', '2025-03-04', '2025-03-11']],
    ['FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', '2025-01-31', ['2025-01-31', '2025-02-28', '2025-03-31', '2025-04-30', '2025-05-30']],
    ['FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13', '2025-06-13', ['2025-06-13', '2026-02-13', '2026-03-13', '2026-11-13']],
    ['FREQ=YEARLY', '2024-02-29', ['2024-02-29', '2028-02-29', '2032-02-29']],
    ['FREQ=YEARLY;BYMONTH=11;BYDAY=4TH', '2024-11-28', ['2024-11-28', '2025-11-27', '2026-11-26', '2027-11-25']],
    ['FREQ=YEARLY;BYMONTH=1,7', '2025-01-15', ['2025-01-15', '2025-07-15', '2026-01-15', '2026-07-15']],
    ['FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', '2025-03-30', ['2025-03-30', '2026-03-29', '2027-03-28']],
    ['FREQ=YEARLY;BYDAY=20MO', '2025-05-19', ['2025-05-19', '2026-05-18', '2027-05-17']],
    ['FREQ=YEARLY;BYYEARDAY=1,-1', '2025-01-01', ['2025-01-01', '2025-12-31', '2026-01-01', '2026-12-31']],
    ['FREQ=YEARLY;INTERVAL=4;BYMONTH=11;BYDAY=TU;BYMONTHDAY=2,3,4,5,6,7,8', '2024-11-05', ['2024-11-05', '2028-11-07', '2032-11-02']],
    ['FREQ=YEARLY;BYMONTHDAY=15', '2025-01-15', ['2025-01-15', '2025-02-15', '2025-03-15', '2025-04-15']],
    // DTSTART is always the first occurrence, and a later day in its own
    // month or year still counts
    ['FREQ=MONTHLY;BYDAY=2FR', '2025-01-01', ['2025-01-01', '2025-01-10', '2025-02-14', '2025-03-14']],
    ['FREQ=YEARLY;BYMONTH=11;BYDAY=4TH', '2025-01-01', ['2025-01-01', '2025-11-27', '2026-11-26']]
];

const pad = value => String(value).padStart(2, '0');
const day = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const at = (iso, hours, minutes = 0) => {
    const [year, month, date] = iso.split('-').map(Number);
    return new Date(year, month - 1, date, hours, minutes);
};

const hostZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zones = [...new Set([hostZone, 'America/New_York', 'Pacific/Auckland'])];
let checks = 0;

for (const zone of zones) {
    for (const [rule, start, expected] of CASES) {
        const label = `${rule} from ${start} in ${zone}`;
        const calendar = new Calendar({ timeZone: zone });
        calendar.addEvent({
            id: 'series',
            title: 'Series',
            start: at(start, 9),
            end: at(start, 10),
            timeZone: zone,
            recurring: true,
            recurrenceRule: rule
        });

        // Everything up to the last expected day, so an extra occurrence in
        // between fails as well as a missing one
        const inRange = calendar.getEventsInRange(at(start, 0), at(expected.at(-1), 23, 59));
        assert.deepEqual(inRange.map(event => day(event.start)), expected, `${label}: range query`);
        for (const event of inRange) {
            assert.equal(event.start.getHours(), 9, `${label}: starts at 09:00 on ${day(event.start)}`);
            checks++;
        }

        const taken = calendar.takeOccurrences('series', expected.length);
        assert.deepEqual(taken.map(occurrence => day(occurrence.start)), expected, `${label}: lazy API`);
        checks += 2;
        calendar.destroy();
    }
}

// A rule that can never match ends after DTSTART instead of looping
{
    const calendar = new Calendar({ timeZone: 'UTC' });
    calendar.addEvent({
        id: 'never',
        title: 'Never',
        start: at('2025-01-15', 9),
        end: at('2025-01-15', 10),
        timeZone: 'UTC',
        recurring: true,
        recurrenceRule: 'FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=31'
    });
    const began = Date.now();
    const found = calendar.getEventsInRange(at('2025-01-01', 0), at('2035-01-01', 0));
    assert.equal(found.length, 1, 'impossible rule: only DTSTART');
    assert.ok(Date.now() - began < 2000, 'impossible rule: ends promptly');
    assert.equal(calendar.takeOccurrences('never', 5).length, 1, 'impossible rule: lazy API');
    checks += 3;
    calendar.destroy();
}

// The stepping helpers work without expansion state, taking the day from
// the date they are given
{
    const engine = new RecurrenceEngineV2();
    const rule = engine._parseRule('FREQ=MONTHLY', 'UTC');
    const next = engine.getNextDate(new Date(Date.UTC(2025, 0, 31, 9)), rule, 'UTC');
    assert.equal(next.toISOString(), '2025-03-31T09:00:00.000Z', 'getNextDate without state');
    checks++;
}

// A range query returns every occurrence in the range, not the first 365
{
    const calendar = new Calendar({ timeZone: 'UTC' });
    calendar.addEvent({
        id: 'daily',
        title: 'Daily',
        start: at('2025-01-01', 9),
        end: at('2025-01-01', 10),
        timeZone: 'UTC',
        recurring: true,
        recurrenceRule: 'FREQ=DAILY'
    });
    const twoYears = calendar.getEventsInRange(at('2025-01-01', 0), at('2026-12-31', 23, 59));
    assert.equal(twoYears.length, 730, 'two years of a daily series');
    assert.equal(day(twoYears.at(-1).start), '2026-12-31', 'two years of a daily series: last day');
    checks += 2;
    calendar.destroy();
}

// Only the engine's hard limit truncates a range query, and it says so once
{
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = message => warnings.push(String(message));
    try {
        const calendar = new Calendar({ timeZone: 'UTC' });
        calendar.addEvent({
            id: 'minutely',
            title: 'Minutely',
            start: at('2025-01-01', 0),
            end: at('2025-01-01', 0, 1),
            timeZone: 'UTC',
            recurring: true,
            recurrenceRule: 'FREQ=MINUTELY'
        });
        const limit = RecurrenceEngineV2.MAX_OCCURRENCES_HARD_LIMIT;
        const first = calendar.getEventsInRange(at('2025-01-01', 0), at('2025-01-31', 0));
        const second = calendar.getEventsInRange(at('2025-01-01', 0), at('2025-02-15', 0));
        assert.equal(first.length, limit, 'hard limit: first query');
        assert.equal(second.length, limit, 'hard limit: second query');
        const truncated = warnings.filter(message => message.includes('results are truncated'));
        assert.equal(truncated.length, 1, 'hard limit: one warning');
        assert.match(truncated[0], /minutely/, 'hard limit: warning names the event');
        checks += 4;
        calendar.destroy();
    } finally {
        console.warn = originalWarn;
    }
}

console.log(`✅ Recurrence day sets: ${checks} checks in ${zones.join(', ')}`);
