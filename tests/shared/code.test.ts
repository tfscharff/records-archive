import { describe, expect, it } from 'vitest';
import {
  cleanFileName,
  cleanSearch,
  countFor,
  fileKey,
  isTimeZone,
  isValidSeries,
  manifestKey,
  newDepositId,
  normalizeSeries,
  parseRecordNumber,
  recordNumber,
  recordStem,
  seriesStem,
  uploadDay,
} from '../../src/shared/code';

describe('record numbers', () => {
  it('removes stray spaces from a series number', () => {
    expect(normalizeSeries('100- 09')).toBe('100-09');
    expect(normalizeSeries(' 100 -09 ')).toBe('100-09');
  });

  it('turns the series into dots and adds the fiscal year, with no prefix', () => {
    expect(seriesStem('100-06')).toBe('100.06');
    expect(seriesStem('100- 09')).toBe('100.09');
    expect(recordStem('100-06', 2018)).toBe('100.06.2018');
    expect(recordStem('A10-B', 2026)).toBe('A10.B.2026');
  });

  it('puts the date and the running number on the end, with no padding or separator', () => {
    const stem = recordStem('100-06', 2018);
    expect([1, 2, 3].map((n) => recordNumber(stem, '20261211', n))).toEqual([
      '100.06.2018.202612111',
      '100.06.2018.202612112',
      '100.06.2018.202612113',
    ]);
    expect(recordNumber(stem, '20261211', 10)).toBe('100.06.2018.2026121110');
    expect(recordNumber(stem, '20261211', 11)).toBe('100.06.2018.2026121111');
  });

  it('reads a whole record number back', () => {
    expect(parseRecordNumber('100.06.2018.202612113')).toEqual({ stem: '100.06.2018', day: '20261211', n: 3 });
    expect(parseRecordNumber(' 100.06.2018.2026121110 ')).toEqual({ stem: '100.06.2018', day: '20261211', n: 10 });
  });

  it.each(['100.06.2018', '100.06', '100.06.2018.20261211', 'rec-100-06-fy2018', '100-06.2018.202612111', ''])(
    'does not take %j for a whole record number',
    (text) => {
      expect(parseRecordNumber(text)).toBeNull();
    },
  );

  it('accepts only series numbers that leave letters, digits and single dots', () => {
    expect(isValidSeries('100-06')).toBe(true);
    expect(isValidSeries('100- 09')).toBe(true);
    expect(isValidSeries('A10-B')).toBe(true);
    for (const bad of ['500/01', '100--06', '-100', '100-', '100_06', '100.06!', '']) expect(isValidSeries(bad), bad).toBe(false);
  });

  it('counts across the whole archive for the day', () => {
    expect(countFor('20261211', '100.06.2018')).toBe(countFor('20261211', '220.01.2025'));
    expect(countFor('20261211', '100.06.2018')).not.toBe(countFor('20261212', '100.06.2018'));
  });

  it('trims and lowers what is typed into a search box', () => {
    expect(cleanSearch('  100.06.2018.202612113\t')).toBe('100.06.2018.202612113');
    expect(cleanSearch(' REC-100-06-FY2018 ')).toBe('rec-100-06-fy2018');
    expect(cleanSearch(undefined)).toBe('');
  });
});

describe('uploadDay', () => {
  it('rolls over at local midnight, not UTC midnight', () => {
    expect(uploadDay(new Date('2026-12-12T03:30:00Z'), 'America/New_York')).toBe('20261211');
    expect(uploadDay(new Date('2026-12-12T05:30:00Z'), 'America/New_York')).toBe('20261212');
  });

  it('follows the time zone it is given', () => {
    const at = new Date('2026-12-12T03:30:00Z');
    expect(uploadDay(at, 'UTC')).toBe('20261212');
    expect(uploadDay(at, 'America/Los_Angeles')).toBe('20261211');
    expect(uploadDay(new Date('2026-12-11T14:30:00Z'), 'Pacific/Auckland')).toBe('20261212');
  });

  it('knows real time zone names only', () => {
    expect(isTimeZone('America/New_York')).toBe(true);
    expect(isTimeZone('Europe/Nowhere')).toBe(false);
    expect(isTimeZone('')).toBe(false);
  });
});

describe('newDepositId', () => {
  it('is the UTC time and a short random suffix', () => {
    expect(newDepositId(new Date('2026-12-11T15:30:00Z'), () => 'k3f9')).toBe('20261211T153000Z-k3f9');
  });
});

describe('cleanFileName', () => {
  it('cannot climb out of a folder', () => {
    const name = cleanFileName('../../a b?.pdf');
    expect(name).not.toMatch(/[/\\?]/);
    expect(name).not.toContain('..');
    // eslint-disable-next-line no-control-regex
    expect(name).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(name.endsWith('.pdf')).toBe(true);
  });

  it('removes control characters and backslashes', () => {
    const name = cleanFileName('C:\\dir\\re\u0000po\nrt\u007f.docx');
    expect(name).not.toMatch(/[/\\:]/);
    // eslint-disable-next-line no-control-regex
    expect(name).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(name.endsWith('.docx')).toBe(true);
  });

  it('gives a name to a file that has none left', () => {
    expect(cleanFileName('')).toBe('unnamed');
    expect(cleanFileName('...')).toBe('unnamed');
    expect(cleanFileName('///')).toBe('unnamed');
  });

  it('keeps ordinary names as they are', () => {
    expect(cleanFileName('Budget 2025 (final).xlsx')).toBe('Budget 2025 (final).xlsx');
    expect(cleanFileName('résumé.pdf')).toBe('résumé.pdf');
  });

  it('cuts long names and keeps the extension', () => {
    const name = cleanFileName(`${'x'.repeat(300)}.pdf`);
    expect(name.length).toBe(200);
    expect(name.endsWith('.pdf')).toBe(true);
    expect(cleanFileName('y'.repeat(300)).length).toBe(200);
  });
});

describe('object keys', () => {
  const stem = '100.06.2018';
  const id = '20261211T153000Z-k3f9';
  const number = '100.06.2018.202612113';

  it('puts each file in a folder named by its own record number, and the manifest beside them', () => {
    expect(fileKey(stem, id, number, 'report.pdf')).toBe(`${stem}/${id}/${number}/report.pdf`);
    expect(manifestKey(stem, id)).toBe(`${stem}/${id}/manifest.json`);
  });

  it('never gives two files the same key, even with the same name', () => {
    const a = fileKey(stem, id, '100.06.2018.202612111', 'report.pdf');
    const b = fileKey(stem, id, '100.06.2018.202612112', 'report.pdf');
    const c = fileKey(stem, '20261212T090000Z-a1b2', '100.06.2018.202612121', 'report.pdf');
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it('keeps a file called manifest.json away from the manifest', () => {
    expect(fileKey(stem, id, number, 'manifest.json')).not.toBe(manifestKey(stem, id));
  });

  it('keeps a hostile name inside the file folder', () => {
    const key = fileKey(stem, id, number, '../manifest.json');
    expect(key.startsWith(`${stem}/${id}/${number}/`)).toBe(true);
    expect(key.slice(`${stem}/${id}/${number}/`.length)).not.toContain('/');
    expect(key).not.toContain('..');
  });
});
