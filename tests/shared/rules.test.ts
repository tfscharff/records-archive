import { describe, expect, it } from 'vitest';
import { parseRule } from '../../src/shared/rules';

describe('parseRule', () => {
  it.each(['Permanent', 'permanent', ' PERMANENT '])('reads %j as permanent', (text) => {
    expect(parseRule(text)).toEqual({ kind: 'permanent' });
  });

  it.each(['N/A', 'n/a', '', '   '])('reads %j as none', (text) => {
    expect(parseRule(text)).toEqual({ kind: 'none' });
  });

  it('reads a plain count of fiscal years', () => {
    expect(parseRule('5 FY')).toEqual({ kind: 'fy_count', years: 5 });
    expect(parseRule('15 FY')).toEqual({ kind: 'fy_count', years: 15 });
    expect(parseRule('5  fy')).toEqual({ kind: 'fy_count', years: 5 });
  });

  it.each(['Current FY', 'Current', 'current'])('reads %j as the current fiscal year', (text) => {
    expect(parseRule(text)).toEqual({ kind: 'current_fy_plus', years: 0 });
  });

  it.each(['Current FY + 4', 'Current FY +4', 'Current \nFY +4', 'current fy+4'])(
    'reads %j as the current fiscal year plus 4',
    (text) => {
      expect(parseRule(text)).toEqual({ kind: 'current_fy_plus', years: 4 });
    },
  );

  it('reads event rules', () => {
    expect(parseRule('Event')).toEqual({ kind: 'event_plus', years: 0 });
    expect(parseRule('Event + 4 FY')).toEqual({ kind: 'event_plus', years: 4 });
    expect(parseRule('Event + 5')).toEqual({ kind: 'event_plus', years: 5 });
    expect(parseRule('Event +1 FY')).toEqual({ kind: 'event_plus', years: 1 });
  });

  // Spellings found in real schedules. An academic year ("AY") counts like a fiscal year.
  it.each<[string, number]>([
    ['7FY', 7],
    ['5FY', 5],
    ['2FY', 2],
    ['3 AY', 3],
    ['2AY', 2],
    ['1 FY', 1],
  ])('reads %j as a count of %i', (text, years) => {
    expect(parseRule(text)).toEqual({ kind: 'fy_count', years });
  });

  it.each<[string, number]>([
    ['Current AY', 0],
    ['Current + 1 FY', 1],
    ['Current + 9 FY', 9],
    ['Current +2 FY', 2],
    ['Current + 2 AY', 2],
    ['Current AY + 4', 4],
    ['Current AY +1', 1],
    ['Current FY +9', 9],
  ])('reads %j as the current year plus %i', (text, years) => {
    expect(parseRule(text)).toEqual({ kind: 'current_fy_plus', years });
  });

  it.each<[string, number]>([
    ['Event+6 FY', 6],
    ['Event + 5FY', 5],
    ['Event + 7FY', 7],
    ['Event + 3 AY', 3],
    ['Event +2 AY', 2],
    ['Event +10 FY', 10],
    ['Event + 50 FY', 50],
  ])('reads %j as the event plus %i', (text, years) => {
    expect(parseRule(text)).toEqual({ kind: 'event_plus', years });
  });

  it.each([
    'Event + 1 versions',
    'Event + 2 versions',
    'Event + 1 Version',
    'Current Version',
    '1 Version',
    'Event + 1 or 3 FY',
    'Event + 3 FY or 3 Instances',
    'Event + 3FY or 3 Instances',
    'Event + 3FT',
  ])('never guesses at %j', (text) => {
    expect(parseRule(text)).toEqual({ kind: 'unrecognised' });
  });

  it.each([
    'Event +1 version',
    'Event or Superseded',
    'Until no longer needed',
    'whenever',
    'Event= ',
    'Current FY + four',
    '5 years',
    '-3 FY',
  ])('reads %j as unrecognised, without throwing', (text) => {
    expect(parseRule(text)).toEqual({ kind: 'unrecognised' });
  });
});
