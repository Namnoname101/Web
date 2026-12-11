import { format, isValid, parse } from 'date-fns';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { hash } from '../../../lib/crypto.js';
import type { UedRecord, UedTerm } from './adapter.js';

export const UED_EXAM_PATH = '/sinhvien/lichthi/xemlichthicanhan';

const LONG_EXAM_PATTERN = /(?:báo\s*cáo|thực\s*hành|vấn\s*đáp|đồ\s*án|tiểu\s*luận)/iu;
const APPROVED_DEFER_PATTERN = /đã\s*duyệt/iu;

/** Returns the immediately preceding academic semester for exam transition lookup
 * (e.g., when the portal banner switches to HK2 while HK1 final exams are still active). */
export function previousUedTerm(term: UedTerm): UedTerm | null {
  if (term.semester === '2') return { academicYear: term.academicYear, semester: '1' };
  if (term.semester === '3') return { academicYear: term.academicYear, semester: '2' };
  const year = Number(term.academicYear);
  if (!Number.isInteger(year) || year <= 2000) return null;
  return { academicYear: String(year - 1), semester: '2' };
}

/**
 * UED personal exam schedule table (#tb_xemlichthicanhan) observed layout (14 cells):
 * 0: Stt (th), 1: Mã HP, 2: Tên HP, 3: Hình thức thi, 4: Giờ thi (HH:mm),
 * 5: Ngày thi (dd-MM-yyyy), 6: Buổi thi, 7: Nhóm HP, 8: Nhóm thi,
 * 9: Tên phòng thi, 10: Ngày ĐK hoãn thi, 11: Lý do, 12: Trạng thái duyệt, 13: Ngày duyệt.
 */
export function extractUedExamRow(cells: string[]): Record<string, string> {
  const clean = cells.map(cell => cell.replace(/\s+/g, ' ').trim());
  return {
    stt: clean[0] || '',
    courseCode: clean[1] || '',
    title: clean[2] || '',
    examFormat: clean[3] || '',
    startTimeText: clean[4] || '',
    examDate: clean[5] || '',
    session: clean[6] || '',
    classGroup: (clean[7] || '').slice(0, 2000),
    examGroup: clean[8] || '',
    location: clean[9] || '',
    deferredAt: clean[10] || '',
    deferReason: clean[11] || '',
    approvalStatus: clean[12] || '',
    approvedAt: clean[13] || '',
  };
}

function parseExamStartUtc(examDate: string, startTimeText: string, timezone: string): Date | null {
  if (!/^\d{2}-\d{2}-\d{4}$/.test(examDate) || !/^\d{2}:\d{2}$/.test(startTimeText)) return null;
  const combined = `${examDate} ${startTimeText}`;
  const wallTime = parse(combined, 'dd-MM-yyyy HH:mm', new Date(2000, 0, 1));
  if (!isValid(wallTime) || format(wallTime, 'dd-MM-yyyy HH:mm') !== combined) return null;
  const utc = fromZonedTime(wallTime, timezone);
  if (!isValid(utc) || formatInTimeZone(utc, timezone, 'dd-MM-yyyy HH:mm') !== combined) return null;
  return utc;
}

function examDurationMinutes(examFormat: string): number {
  return LONG_EXAM_PATTERN.test(examFormat) ? 120 : 90;
}

/** Pure exam mapper: skips unscheduled/invalid rows cleanly instead of inventing dates. */
export function parseUedExamRows(rows: Record<string, string>[], term: UedTerm, timezone: string): UedRecord[] {
  const results: UedRecord[] = [];
  const seen = new Map<string, number>();

  for (const raw of rows) {
    const courseCode = (raw.courseCode || '').trim();
    const title = (raw.title || '').trim();
    const examDate = (raw.examDate || '').trim();
    const startTimeText = (raw.startTimeText || '').trim();
    if (!courseCode || !title || !examDate || !startTimeText) continue;

    const startUtc = parseExamStartUtc(examDate, startTimeText, timezone);
    if (!startUtc) continue;

    const examFormat = (raw.examFormat || '').trim();
    const durationMin = examDurationMinutes(examFormat);
    const endUtc = new Date(startUtc.getTime() + durationMin * 60_000);
    const location = (raw.location || '').trim().slice(0, 255) || null;
    const examGroup = (raw.examGroup || '').trim();
    const deferredAt = (raw.deferredAt || '').trim();
    const approvalStatus = (raw.approvalStatus || '').trim();
    const cancelled = Boolean(deferredAt && APPROVED_DEFER_PATTERN.test(approvalStatus));

    // Keep externalId stable across room or time adjustments for the same exam group.
    const baseIdentity = `ued-exam:${term.academicYear}:${term.semester}:${courseCode}:${examGroup || examDate}`;
    const occurrence = seen.get(baseIdentity) ?? 0;
    seen.set(baseIdentity, occurrence + 1);
    const externalId = hash(occurrence === 0 ? baseIdentity : `${baseIdentity}:${occurrence}`);

    const eventTitle = (examFormat ? `[Thi · ${examFormat}] ${title}` : `[Thi] ${title}`).slice(0, 255);

    results.push({
      externalId,
      pageKey: 'exam',
      category: 'EXAM',
      title: title.slice(0, 255),
      term,
      fields: raw,
      schedule: {
        externalId,
        title: eventTitle,
        startTime: startUtc.toISOString(),
        endTime: endUtc.toISOString(),
        location,
        eventType: 'CLASS',
        cancelled,
      },
    });
  }

  return results;
}
