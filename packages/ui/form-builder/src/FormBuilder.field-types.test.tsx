/**
 * PRC-M637 (owner topic 19 Option A): FieldType lists only the types
 * FormBuilder renders. Each declared type gets its own control; a type outside
 * the union (untyped JSON schema) renders nothing instead of a misleading
 * plain <input>.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FormBuilder } from './FormBuilder';
import type { FieldType, FormSchema } from './types';

const INPUT_TYPES = ['text', 'email', 'password', 'number', 'tel', 'url', 'date'] as const;

function schemaFor(type: string, extra: Record<string, unknown> = {}): FormSchema {
  return {
    sections: [
      {
        fields: [
          {
            name: 'field',
            label: `Field ${type}`,
            type: type as FieldType,
            options: [
              { label: 'One', value: '1' },
              { label: 'Two', value: '2' },
            ],
            ...extra,
          },
        ],
      },
    ],
  };
}

describe('FormBuilder field types (PRC-M637)', () => {
  it.each(INPUT_TYPES)('renders %s as a native input of that type', (type) => {
    const { container } = render(<FormBuilder schema={schemaFor(type)} onSubmit={vi.fn()} />);
    const input = container.querySelector('#field-field, input[name="field"]');
    expect(input?.tagName).toBe('INPUT');
    expect(input?.getAttribute('type')).toBe(type);
  });

  it('renders textarea, select, radio and checkbox with their own controls', () => {
    const { container, unmount } = render(
      <FormBuilder schema={schemaFor('textarea')} onSubmit={vi.fn()} />,
    );
    expect(container.querySelector('textarea[name="field"]')).not.toBeNull();
    unmount();
    const select = render(<FormBuilder schema={schemaFor('select')} onSubmit={vi.fn()} />);
    expect(select.container.querySelector('select[name="field"]')).not.toBeNull();
    select.unmount();
    const radio = render(<FormBuilder schema={schemaFor('radio')} onSubmit={vi.fn()} />);
    expect(radio.container.querySelectorAll('input[type="radio"][name="field"]')).toHaveLength(2);
    radio.unmount();
    const checkbox = render(<FormBuilder schema={schemaFor('checkbox')} onSubmit={vi.fn()} />);
    expect(checkbox.container.querySelector('input[type="checkbox"][name="field"]')).not.toBeNull();
  });

  it.each(['multiselect', 'datetime', 'file', 'hidden'])(
    'does not render the removed %s type as a plain input',
    (type) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { container } = render(<FormBuilder schema={schemaFor(type)} onSubmit={vi.fn()} />);
      expect(container.querySelector('[name="field"]')).toBeNull();
      expect(screen.queryByText(`Field ${type}`)).toBeNull();
      expect(error).toHaveBeenCalledWith(`FormBuilder: unsupported field type "${type}"`);
      error.mockRestore();
    },
  );
});
