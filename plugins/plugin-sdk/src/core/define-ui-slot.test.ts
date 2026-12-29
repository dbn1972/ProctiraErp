/**
 * Tests for defineUISlot (PRC-L486: previously untested SDK area).
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { defineUISlot } from './define-ui-slot.js';

describe('defineUISlot', () => {
  it('returns the definition with the given label, icon and order', () => {
    expect(
      defineUISlot('dashboard.widget', 'attendance-widget', {
        label: 'Attendance',
        icon: 'chart-bar',
        order: 10,
      }),
    ).toEqual({
      slotId: 'dashboard.widget',
      componentId: 'attendance-widget',
      label: 'Attendance',
      icon: 'chart-bar',
      order: 10,
    });
  });

  it('defaults order to 100 and leaves icon undefined', () => {
    const slot = defineUISlot('dashboard.widget', 'w', { label: 'W' });
    expect(slot.order).toBe(100);
    expect(slot.icon).toBeUndefined();
  });

  it('throws when slotId is missing', () => {
    expect(() => defineUISlot('', 'w', { label: 'W' })).toThrow(/slotId is required/);
  });

  it('throws when componentId is missing', () => {
    expect(() => defineUISlot('dashboard.widget', '', { label: 'W' })).toThrow(
      /componentId is required/,
    );
  });

  it('throws when options.label is missing', () => {
    expect(() => defineUISlot('dashboard.widget', 'w', { label: '' })).toThrow(
      /options\.label is required/,
    );
  });

  describe('PRC-L483: define-time catalogue check', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('warns (does not throw) for a UI slot outside the catalogue', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const slot = defineUISlot('dashboard-widget.main', 'w', { label: 'W' });
      expect(slot.slotId).toBe('dashboard-widget.main');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain("UI slot 'dashboard-widget.main'");
    });

    it('does not warn for a catalogue UI slot', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      defineUISlot('dashboard.widget', 'w', { label: 'W' });
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
