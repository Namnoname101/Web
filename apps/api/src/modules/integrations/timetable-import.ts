import { fromZonedTime } from 'date-fns-tz';

export interface ImportedTimetableEvent {
  title: string;
  startTime: Date;
  endTime: Date;
  location: string | null;
  eventType: 'CLASS' | 'PERSONAL' | 'DEADLINE';
  externalKey: string;
}

export interface TimetableImportResult {
  events: ImportedTimetableEvent[];
  skipped: number;
  errors: string[];
}

const MAX_EVENTS = 500;
const MAX_ERRORS = 20;

function unescapeIcs(value: string): string {
  return value
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

function parseIcsDateTime(rawValue: string, params: string, defaultTimezone: string): Date | null {
  const value = rawValue.trim();
  const isDateOnly = /VALUE=DATE\b/i.test(params) || /^\d{8}$/.test(value);
  const tzMatch = params.match(/TZID=([^;:]+)/i);
  const tz = tzMatch ? tzMatch[1].replace(/^"|"$/g, '').trim() : defaultTimezone;

  if (isDateOnly) {
    const m = value.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (!m) return null;
    try {
      const date = fromZonedTime(`${m[1]}-${m[2]}-${m[3]}T07:00:00`, tz);
      return Number.isNaN(date.getTime()) ? null : date;
    } catch {
      return null;
    }
  }

  const dtMatch = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i);
  if (!dtMatch) {
    const fallback = new Date(value);
    return Number.isNaN(fallback.getTime()) ? null : fallback;
  }

  const [, y, mo, d, h, mi, s = '00', isUtc] = dtMatch;
  const isoLocal = `${y}-${mo}-${d}T${h}:${mi}:${s}`;
  if (isUtc) {
    const date = new Date(`${isoLocal}Z`);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  try {
    const date = fromZonedTime(isoLocal, tz);
    return Number.isNaN(date.getTime()) ? null : date;
  } catch {
    return null;
  }
}

function parseIcs(content: string, defaultTimezone: string): TimetableImportResult {
  const unfolded = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '');
  const lines = unfolded.split('\n');
  const events: ImportedTimetableEvent[] = [];
  const errors: string[] = [];
  let skipped = 0;

  let current: {
    summary?: string;
    location?: string;
    uid?: string;
    dtstart?: { value: string; params: string };
    dtend?: { value: string; params: string };
  } | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.toUpperCase() === 'BEGIN:VEVENT') {
      current = {};
      continue;
    }
    if (line.toUpperCase() === 'END:VEVENT') {
      if (!current) continue;
      if (events.length >= MAX_EVENTS) {
        skipped++;
        current = null;
        continue;
      }
      const title = current.summary ? unescapeIcs(current.summary).slice(0, 255) : '';
      const startTime = current.dtstart ? parseIcsDateTime(current.dtstart.value, current.dtstart.params, defaultTimezone) : null;
      const endTime = current.dtend
        ? parseIcsDateTime(current.dtend.value, current.dtend.params, defaultTimezone)
        : (startTime ? new Date(+startTime + 60 * 60_000) : null);

      if (!title || !startTime || !endTime || +endTime <= +startTime) {
        skipped++;
        if (errors.length < MAX_ERRORS) errors.push(`Skipped invalid VEVENT "${title || 'untitled'}".`);
      } else {
        const location = current.location ? unescapeIcs(current.location).slice(0, 255) : null;
        events.push({
          title,
          startTime,
          endTime,
          location: location || null,
          eventType: 'CLASS',
          externalKey: (current.uid?.trim() || `${title}|${startTime.toISOString()}|${endTime.toISOString()}`).slice(0, 512),
        });
      }
      current = null;
      continue;
    }
    if (!current) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const head = line.slice(0, colonIdx);
    const val = line.slice(colonIdx + 1);
    const semiIdx = head.indexOf(';');
    const prop = (semiIdx === -1 ? head : head.slice(0, semiIdx)).toUpperCase();
    const params = semiIdx === -1 ? '' : head.slice(semiIdx + 1);

    if (prop === 'SUMMARY') current.summary = val;
    else if (prop === 'LOCATION') current.location = val;
    else if (prop === 'UID') current.uid = val;
    else if (prop === 'DTSTART') current.dtstart = { value: val, params };
    else if (prop === 'DTEND') current.dtend = { value: val, params };
  }

  return deduplicateEvents({ events, skipped, errors });
}

function splitCsvLine(line: string): string[] {
  const cols: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

function parseFlexibleDateTime(raw: string, defaultTimezone: string): Date | null {
  const value = raw.trim();
  if (!value) return null;
  if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(value)) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const localMatch = value.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?$/);
  if (localMatch) {
    try {
      const date = fromZonedTime(`${localMatch[1]}T${localMatch[2]}:${localMatch[3] || '00'}`, defaultTimezone);
      return Number.isNaN(date.getTime()) ? null : date;
    } catch {
      return null;
    }
  }
  const fallback = new Date(value);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

function parseCsv(content: string, defaultTimezone: string): TimetableImportResult {
  const lines = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter(l => l.trim().length > 0);
  if (lines.length === 0) return { events: [], skipped: 0, errors: ['Empty CSV content.'] };

  const header = splitCsvLine(lines[0]).map(h => h.toLowerCase().replace(/\s+/g, '_'));
  const findCol = (names: string[]) => header.findIndex(h => names.includes(h));
  const titleIdx = findCol(['title', 'ten', 'ten_mon', 'subject', 'summary']);
  const startIdx = findCol(['starttime', 'start_time', 'start', 'bat_dau', 'dtstart']);
  const endIdx = findCol(['endtime', 'end_time', 'end', 'ket_thuc', 'dtend']);
  const locIdx = findCol(['location', 'phong', 'room', 'dia_diem']);
  const typeIdx = findCol(['eventtype', 'event_type', 'type', 'loai']);

  if (titleIdx === -1 || startIdx === -1 || endIdx === -1) {
    return {
      events: [],
      skipped: Math.max(0, lines.length - 1),
      errors: ['CSV header must include title, startTime, endTime (or ten, bat_dau, ket_thuc).'],
    };
  }

  const events: ImportedTimetableEvent[] = [];
  const errors: string[] = [];
  let skipped = 0;

  for (let i = 1; i < lines.length; i++) {
    if (events.length >= MAX_EVENTS) {
      skipped++;
      continue;
    }
    const cols = splitCsvLine(lines[i]);
    const title = (cols[titleIdx] || '').trim().slice(0, 255);
    const startTime = parseFlexibleDateTime(cols[startIdx] || '', defaultTimezone);
    const endTime = parseFlexibleDateTime(cols[endIdx] || '', defaultTimezone);
    const location = locIdx >= 0 ? ((cols[locIdx] || '').trim().slice(0, 255) || null) : null;
    const rawType = typeIdx >= 0 ? (cols[typeIdx] || '').trim().toUpperCase() : 'CLASS';
    const eventType: ImportedTimetableEvent['eventType'] =
      rawType === 'PERSONAL' || rawType === 'DEADLINE' ? rawType : 'CLASS';

    if (!title || !startTime || !endTime || +endTime <= +startTime) {
      skipped++;
      if (errors.length < MAX_ERRORS) errors.push(`Row ${i + 1}: invalid title or time range.`);
      continue;
    }

    events.push({
      title,
      startTime,
      endTime,
      location,
      eventType,
      externalKey: `${title}|${startTime.toISOString()}|${endTime.toISOString()}`.slice(0, 512),
    });
  }

  return deduplicateEvents({ events, skipped, errors });
}

function deduplicateEvents(result: TimetableImportResult): TimetableImportResult {
  const seen = new Set<string>();
  const unique: ImportedTimetableEvent[] = [];
  let dupes = 0;
  for (const ev of result.events) {
    const key = `${ev.title.toLowerCase()}|${ev.startTime.toISOString()}|${ev.endTime.toISOString()}`;
    if (seen.has(key)) {
      dupes++;
      continue;
    }
    seen.add(key);
    unique.push(ev);
  }
  return { events: unique, skipped: result.skipped + dupes, errors: result.errors };
}

export function parseTimetableImport(
  format: 'ics' | 'csv',
  content: string,
  defaultTimezone = 'Asia/Ho_Chi_Minh',
): TimetableImportResult {
  if (!content || !content.trim()) {
    return { events: [], skipped: 0, errors: ['Empty import content.'] };
  }
  return format === 'ics'
    ? parseIcs(content, defaultTimezone)
    : parseCsv(content, defaultTimezone);
}
