import { describe, expect, it } from 'vitest';
import { decideInterruption, inQuietHours, type AttentionBudget } from './attention.js';

const budget = (overrides: Partial<AttentionBudget> = {}): AttentionBudget => ({
  quietFrom: null,
  quietTo: null,
  timeZone: 'UTC',
  maxInterruptionsPerHour: 4,
  minPriority: 'normal',
  urgentOverridesQuiet: true,
  interruptionsLastHour: 0,
  ...overrides,
});

/** 2026-09-03 was a Thursday; the date is irrelevant, only the wall clock is read. */
const at = (utc: string) => new Date(`2026-09-03T${utc}Z`);

describe('quiet hours', () => {
  it('is never quiet when no window is set', () => {
    expect(inQuietHours(at('03:00:00'), budget())).toBe(false);
  });

  it('wraps midnight', () => {
    const night = budget({ quietFrom: '23:00', quietTo: '07:00' });
    expect(inQuietHours(at('23:30:00'), night)).toBe(true);
    expect(inQuietHours(at('03:00:00'), night)).toBe(true);
    expect(inQuietHours(at('06:59:59'), night)).toBe(true);
    expect(inQuietHours(at('07:00:00'), night)).toBe(false);
    expect(inQuietHours(at('12:00:00'), night)).toBe(false);
  });

  it('is inclusive at the start and exclusive at the end', () => {
    const window = budget({ quietFrom: '13:00', quietTo: '14:00' });
    expect(inQuietHours(at('12:59:59'), window)).toBe(false);
    expect(inQuietHours(at('13:00:00'), window)).toBe(true);
    expect(inQuietHours(at('13:59:59'), window)).toBe(true);
    expect(inQuietHours(at('14:00:00'), window)).toBe(false);
  });

  it('reads the wall clock in the person’s own zone', () => {
    // 23:30 UTC is 01:30 the next day in Madrid, which is inside a 23:00–07:00 window
    // there; and 21:30 UTC is 23:30 in Madrid, which is inside it too while 21:30 UTC is not.
    const madrid = budget({ quietFrom: '23:00', quietTo: '07:00', timeZone: 'Europe/Madrid' });
    expect(inQuietHours(at('21:30:00'), madrid)).toBe(true);
    expect(inQuietHours(at('19:00:00'), madrid)).toBe(false);
  });

  it('treats an unknown time zone as no quiet hours rather than as an error', () => {
    const broken = budget({ quietFrom: '23:00', quietTo: '07:00', timeZone: 'Mars/Olympus' });
    expect(inQuietHours(at('23:30:00'), broken)).toBe(false);
  });

  it('treats an empty window as no quiet hours, not as permanent silence', () => {
    expect(inQuietHours(at('09:00:00'), budget({ quietFrom: '09:00', quietTo: '09:00' }))).toBe(
      false,
    );
  });
});

describe('interruption budget', () => {
  it('lets an ordinary notification through', () => {
    expect(decideInterruption('normal', budget(), at('10:00:00'))).toEqual({
      interrupt: true,
      reason: null,
    });
  });

  it('withholds anything below the stated threshold', () => {
    expect(decideInterruption('low', budget(), at('10:00:00'))).toEqual({
      interrupt: false,
      reason: 'below_threshold',
    });
  });

  it('withholds during quiet hours', () => {
    const night = budget({ quietFrom: '23:00', quietTo: '07:00' });
    expect(decideInterruption('high', night, at('03:00:00')).reason).toBe('quiet_hours');
  });

  it('lets urgent through a quiet hour when that is what was asked for', () => {
    const night = budget({ quietFrom: '23:00', quietTo: '07:00' });
    expect(decideInterruption('urgent', night, at('03:00:00')).interrupt).toBe(true);
  });

  it('honours a person who turned that off', () => {
    const night = budget({
      quietFrom: '23:00',
      quietTo: '07:00',
      urgentOverridesQuiet: false,
    });
    expect(decideInterruption('urgent', night, at('03:00:00')).reason).toBe('quiet_hours');
  });

  it('stops at the hourly cap', () => {
    const spent = budget({ maxInterruptionsPerHour: 4, interruptionsLastHour: 4 });
    expect(decideInterruption('high', spent, at('10:00:00')).reason).toBe('budget_exhausted');
    expect(
      decideInterruption('high', { ...spent, interruptionsLastHour: 3 }, at('10:00:00')).interrupt,
    ).toBe(true);
  });

  it('lets urgent past an exhausted budget', () => {
    const spent = budget({ maxInterruptionsPerHour: 4, interruptionsLastHour: 99 });
    expect(decideInterruption('urgent', spent, at('10:00:00')).interrupt).toBe(true);
  });

  it('a cap of zero silences everything ordinary without silencing the inbox', () => {
    const off = budget({ maxInterruptionsPerHour: 0 });
    expect(decideInterruption('high', off, at('10:00:00')).reason).toBe('budget_exhausted');
    expect(decideInterruption('urgent', off, at('10:00:00')).interrupt).toBe(true);
  });

  it('checks the threshold before the hour, so a muted kind is never blamed on the budget', () => {
    const spent = budget({ minPriority: 'high', interruptionsLastHour: 99 });
    expect(decideInterruption('normal', spent, at('10:00:00')).reason).toBe('below_threshold');
  });
});
