import { describe, expect, it } from 'vitest';
import {
  extractUedExamRow,
  parseUedExamRows,
  previousUedTerm,
} from '../../src/modules/integrations/ued/exam.js';

const termHk1 = { academicYear: '2026', semester: '1' };

describe('UED exam schedule parsing', () => {
  it('maps observed UED exam rows (including long classGroup) to UTC school events', () => {
    const longGroups = '24-0113,24-0123,24-0124,24-0229,24-0230,24-0301,24-0302,24-0303,24-0304,24-0305,24-0306,24-0307,24-0308,24-0309,24-0310,24-0311,24-0312,24-0314,24-0315,24-0316,24-0317,24-0318,24-0319,24-0320,24-0321,24-0322,24-0325,24-0326,24-0327,24-0328,24-0331,25-0332';
    const rawRows = [
      extractUedExamRow(['1', '31231330', 'Khai phá dữ liệu', 'Báo cáo', '07:30', '11-12-2026', 'Sáng', '24-0101', '1', 'A6-402', '', '', '', '']),
      extractUedExamRow(['2', '21221904', 'Lịch sử Đảng Cộng sản Việt Nam', 'Trắc nghiệm', '07:30', '15-12-2026', 'Sáng', longGroups, '4', 'B3-201', '', '', '', '']),
      extractUedExamRow(['4', '31231016', 'Công nghệ phần mềm', 'Báo cáo', '13:30', '22-12-2026', 'Chiều', '24-0102', '2', 'A6-402', '', '', '', '']),
      extractUedExamRow(['6', '31241283', 'Hệ quản trị cơ sở dữ liệu', 'Thực hành', '07:30', '26-12-2026', 'Sáng', '24-0301', '4', 'A6-402', '', '', '', '']),
    ];

    const records = parseUedExamRows(rawRows, termHk1, 'Asia/Ho_Chi_Minh');
    expect(records).toHaveLength(4);

    // Báo cáo: 120 minutes (07:30–09:30 GMT+7 -> 00:30Z–02:30Z)
    expect(records[0]).toMatchObject({
      pageKey: 'exam',
      category: 'EXAM',
      title: 'Khai phá dữ liệu',
      term: termHk1,
      schedule: {
        title: '[Thi · Báo cáo] Khai phá dữ liệu',
        startTime: '2026-12-11T00:30:00.000Z',
        endTime: '2026-12-11T02:30:00.000Z',
        location: 'A6-402',
        eventType: 'CLASS',
        cancelled: false,
      },
    });

    // Trắc nghiệm: 90 minutes (07:30–09:00 GMT+7 -> 00:30Z–02:00Z)
    expect(records[1]).toMatchObject({
      title: 'Lịch sử Đảng Cộng sản Việt Nam',
      schedule: {
        title: '[Thi · Trắc nghiệm] Lịch sử Đảng Cộng sản Việt Nam',
        startTime: '2026-12-15T00:30:00.000Z',
        endTime: '2026-12-15T02:00:00.000Z',
        location: 'B3-201',
        cancelled: false,
      },
    });

    // Afternoon exam: 13:30–15:30 GMT+7 -> 06:30Z–08:30Z
    expect(records[2].schedule).toMatchObject({
      startTime: '2026-12-22T06:30:00.000Z',
      endTime: '2026-12-22T08:30:00.000Z',
    });

    // Thực hành: 120 minutes
    expect(records[3].schedule).toMatchObject({
      startTime: '2026-12-26T00:30:00.000Z',
      endTime: '2026-12-26T02:30:00.000Z',
    });
  });

  it('keeps externalId stable when exam room or time changes for the same course and exam group', () => {
    const base = extractUedExamRow(['1', '31231330', 'Khai phá dữ liệu', 'Báo cáo', '07:30', '11-12-2026', 'Sáng', '24-0101', '1', 'A6-402', '', '', '', '']);
    const moved = extractUedExamRow(['1', '31231330', 'Khai phá dữ liệu', 'Báo cáo', '08:00', '11-12-2026', 'Sáng', '24-0101', '1', 'B3-105', '', '', '', '']);
    const [r1] = parseUedExamRows([base], termHk1, 'Asia/Ho_Chi_Minh');
    const [r2] = parseUedExamRows([moved], termHk1, 'Asia/Ho_Chi_Minh');
    expect(r1.externalId).toBe(r2.externalId);
  });

  it('marks an exam cancelled when deferment is approved and ignores rows with missing or invalid dates', () => {
    const deferred = extractUedExamRow(['1', '31231330', 'Khai phá dữ liệu', 'Báo cáo', '07:30', '11-12-2026', 'Sáng', '24-0101', '1', 'A6-402', '09-12-2026', 'Ốm', 'Đã duyệt', '10-12-2026']);
    const unscheduled = extractUedExamRow(['2', '31221207', 'Đồ án chuyên ngành', 'Báo cáo', '', '', '', '24-0101', '', '', '', '', '', '']);
    const badDate = extractUedExamRow(['3', '31229999', 'Môn lỗi ngày', 'Tự luận', '07:30', '31-02-2026', 'Sáng', '24-0101', '1', 'A1-101', '', '', '', '']);

    const records = parseUedExamRows([deferred, unscheduled, badDate], termHk1, 'Asia/Ho_Chi_Minh');
    expect(records).toHaveLength(1);
    expect(records[0].schedule?.cancelled).toBe(true);
  });

  it('computes the immediately preceding academic semester for exam transition lookup', () => {
    expect(previousUedTerm({ academicYear: '2026', semester: '2' })).toEqual({ academicYear: '2026', semester: '1' });
    expect(previousUedTerm({ academicYear: '2026', semester: '3' })).toEqual({ academicYear: '2026', semester: '2' });
    expect(previousUedTerm({ academicYear: '2026', semester: '1' })).toEqual({ academicYear: '2025', semester: '2' });
  });
});
