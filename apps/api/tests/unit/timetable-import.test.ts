import { describe, expect, it } from 'vitest';
import { parseTimetableImport } from '../../src/modules/integrations/timetable-import.js';

describe('parseTimetableImport', () => {
  it('parses ICS with UTC and floating local VEVENTs, folded lines, and escaped commas', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:utc-event-1',
      'SUMMARY:Math Lecture\\, Room 2',
      'DTSTART:20261225T020000Z',
      'DTEND:20261225T033000Z',
      'LOCATION:Hall A\\, Building',
      '  1',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:local-event-2',
      'SUMMARY:Physics',
      '  Lab',
      'DTSTART:20261225T090000',
      'DTEND:20261225T103000',
      'LOCATION:Phòng B201\\, Tầng 2',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const result = parseTimetableImport('ics', ics);

    expect(result.errors).toEqual([]);
    expect(result.skipped).toBe(0);
    expect(result.events).toHaveLength(2);

    expect(result.events[0]).toMatchObject({
      title: 'Math Lecture, Room 2',
      location: 'Hall A, Building 1',
      eventType: 'CLASS',
      externalKey: 'utc-event-1',
    });
    expect(result.events[0].startTime.toISOString()).toBe('2026-12-25T02:00:00.000Z');
    expect(result.events[0].endTime.toISOString()).toBe('2026-12-25T03:30:00.000Z');

    expect(result.events[1]).toMatchObject({
      title: 'Physics Lab',
      location: 'Phòng B201, Tầng 2',
      eventType: 'CLASS',
      externalKey: 'local-event-2',
    });
    expect(result.events[1].startTime.toISOString()).toBe('2026-12-25T02:00:00.000Z');
    expect(result.events[1].endTime.toISOString()).toBe('2026-12-25T03:30:00.000Z');
  });

  it('parses CSV with an English header and quoted commas', () => {
    const csv = [
      'title,startTime,endTime,location,eventType',
      '"Calculus, Part 1",2026-12-25T09:00,2026-12-25T10:30,"Room A, Floor 2",CLASS',
      'Study Group,2026-12-26T14:00:00,2026-12-26T15:00:00,Room B,PERSONAL',
    ].join('\n');

    const result = parseTimetableImport('csv', csv);

    expect(result.errors).toEqual([]);
    expect(result.skipped).toBe(0);
    expect(result.events).toHaveLength(2);

    expect(result.events[0]).toMatchObject({
      title: 'Calculus, Part 1',
      location: 'Room A, Floor 2',
      eventType: 'CLASS',
      externalKey: 'Calculus, Part 1|2026-12-25T02:00:00.000Z|2026-12-25T03:30:00.000Z',
    });
    expect(result.events[0].startTime.toISOString()).toBe('2026-12-25T02:00:00.000Z');
    expect(result.events[0].endTime.toISOString()).toBe('2026-12-25T03:30:00.000Z');

    expect(result.events[1]).toMatchObject({
      title: 'Study Group',
      location: 'Room B',
      eventType: 'PERSONAL',
      externalKey: 'Study Group|2026-12-26T07:00:00.000Z|2026-12-26T08:00:00.000Z',
    });
    expect(result.events[1].startTime.toISOString()).toBe('2026-12-26T07:00:00.000Z');
    expect(result.events[1].endTime.toISOString()).toBe('2026-12-26T08:00:00.000Z');
  });

  it('parses CSV with a Vietnamese header', () => {
    const csv = [
      'ten,bat_dau,ket_thuc,phong,loai',
      'Lập trình,2026-12-28T07:00,2026-12-28T09:00,Phòng C301,DEADLINE',
    ].join('\n');

    const result = parseTimetableImport('csv', csv);

    expect(result.errors).toEqual([]);
    expect(result.skipped).toBe(0);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      title: 'Lập trình',
      location: 'Phòng C301',
      eventType: 'DEADLINE',
      externalKey: 'Lập trình|2026-12-28T00:00:00.000Z|2026-12-28T02:00:00.000Z',
    });
    expect(result.events[0].startTime.toISOString()).toBe('2026-12-28T00:00:00.000Z');
    expect(result.events[0].endTime.toISOString()).toBe('2026-12-28T02:00:00.000Z');
  });

  it('deduplicates events and skips rows with endTime <= startTime', () => {
    const csv = [
      'title,startTime,endTime',
      'Duplicate,2026-12-25T09:00,2026-12-25T10:00',
      'Duplicate,2026-12-25T09:00,2026-12-25T10:00',
      'Backwards,2026-12-25T11:00,2026-12-25T10:00',
      'Equal,2026-12-25T11:00,2026-12-25T11:00',
    ].join('\n');

    const result = parseTimetableImport('csv', csv);

    expect(result.events).toHaveLength(1);
    expect(result.events[0].title).toBe('Duplicate');
    expect(result.skipped).toBe(3);
    expect(result.errors).toEqual([
      'Row 4: invalid title or time range.',
      'Row 5: invalid title or time range.',
    ]);
  });

  it('returns an error for empty content without throwing', () => {
    expect(parseTimetableImport('csv', '')).toEqual({
      events: [],
      skipped: 0,
      errors: ['Empty import content.'],
    });
    expect(parseTimetableImport('ics', '   \n\t  ')).toEqual({
      events: [],
      skipped: 0,
      errors: ['Empty import content.'],
    });
  });
});
