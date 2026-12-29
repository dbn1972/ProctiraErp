/**
 * Tests for defineHook
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { defineHook } from './define-hook.js';

describe('defineHook', () => {
  it('should create a hook definition with default priority', () => {
    const handler = async () => ({ success: true, executionTimeMs: 0 });
    const hook = defineHook('student.after-create', handler);

    expect(hook.extensionPointId).toBe('student.after-create');
    expect(hook.priority).toBe(100);
    expect(hook.handler).toBe(handler);
  });

  it('should accept custom priority', () => {
    const handler = async () => ({ success: true, executionTimeMs: 0 });
    const hook = defineHook('student.before-create', handler, { priority: 50 });

    expect(hook.priority).toBe(50);
  });

  it('should throw if extensionPointId is empty', () => {
    const handler = async () => ({ success: true, executionTimeMs: 0 });
    expect(() => defineHook('', handler)).toThrow('extensionPointId is required');
  });

  it('should throw if handler is not a function', () => {
    expect(() => defineHook('student.after-create', 'not-a-function' as any)).toThrow(
      'handler must be a function',
    );
  });

  describe('PRC-L483: define-time catalogue check', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('warns (does not throw) for an extension point outside the catalogue', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const handler = async () => ({ success: true, executionTimeMs: 0 });
      const hook = defineHook('report.export', handler);
      expect(hook.extensionPointId).toBe('report.export');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain("extension point 'report.export'");
    });

    it('does not warn for a catalogue extension point', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      defineHook('student.after-create', async () => ({ success: true, executionTimeMs: 0 }));
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
