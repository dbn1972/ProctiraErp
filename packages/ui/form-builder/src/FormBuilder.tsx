'use client';

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { get, useForm, type RegisterOptions } from 'react-hook-form';

import { compileSchemaPattern } from './pattern-safety';
import type {
  CustomValidator,
  FormBuilderLabels,
  FormBuilderProps,
  FormFieldSchema,
  ValidationRule,
} from './types';

const looselyEqual = (a: unknown, b: unknown): boolean =>
  a === b ||
  (a !== undefined && a !== null && b !== undefined && b !== null && String(a) === String(b));

/** Evaluate a field's `visibleWhen` against current form values. */
function isVisibleIn(field: FormFieldSchema, values: Record<string, unknown>): boolean {
  if (!field.visibleWhen) return true;
  const { field: depField, value, operator = 'eq' } = field.visibleWhen;
  const actual: unknown = get(values, depField);
  switch (operator) {
    case 'neq':
      return !looselyEqual(actual, value);
    case 'in':
      return Array.isArray(value) && value.some((v) => looselyEqual(actual, v));
    default:
      return looselyEqual(actual, value);
  }
}

/** Remove a (possibly dotted) key from a nested object in place. */
function unsetPath(target: Record<string, unknown>, path: string): void {
  const parts = path.split('.');
  let node: unknown = target;
  for (const part of parts.slice(0, -1)) {
    if (node === null || typeof node !== 'object') return;
    node = (node as Record<string, unknown>)[part];
  }
  if (node !== null && typeof node === 'object') {
    delete (node as Record<string, unknown>)[parts[parts.length - 1] as string];
  }
}

/** English fallbacks for built-in strings; override via the `labels` prop. */
export const DEFAULT_FORM_BUILDER_LABELS: Required<FormBuilderLabels> = {
  selectPlaceholder: 'Select...',
  submit: 'Submit',
  submitting: 'Submitting...',
  cancel: 'Cancel',
  errorSummaryTitle: 'There is a problem',
  submitError: 'Something went wrong. Please try again.',
};

/** Module constant so the default prop keeps a stable identity across renders. */
const EMPTY_DEFAULTS: Record<string, unknown> = Object.freeze({}) as Record<string, unknown>;

/** Stable default for `validators` so validation options are not rebuilt every render. */
const EMPTY_VALIDATORS: Record<string, CustomValidator> = Object.freeze({}) as Record<
  string,
  CustomValidator
>;

/** Content key for defaultValues so inline object literals do not trigger resets. */
function defaultsKeyOf(values: Record<string, unknown>): string {
  try {
    return JSON.stringify(values);
  } catch {
    return String(Math.random());
  }
}

/** Deep-copy plain form data (falls back to a shallow copy for non-cloneable values). */
function structuredCloneSafe(data: Record<string, unknown>): Record<string, unknown> {
  try {
    return structuredClone(data);
  } catch {
    return { ...data };
  }
}

/**
 * Schema mistakes (unknown rule type / validator name) throw in development
 * and test so they are caught early, and log in production so a bad schema
 * never silently drops validation nor crashes a live form.
 */
function reportSchemaError(message: string): void {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.['NODE_ENV'];
  if (env === 'development' || env === 'test') {
    throw new Error(`[FormBuilder] ${message}`);
  }
  console.error(`[FormBuilder] ${message}`);
}

/**
 * FormBuilder component for dynamic form rendering from JSON schema.
 * Built on React Hook Form. Meets WCAG 2.1 Level AA accessibility standards.
 *
 * @example
 * ```tsx
 * <FormBuilder
 *   schema={{
 *     sections: [{
 *       title: 'Personal Info',
 *       fields: [{ name: 'firstName', label: 'First Name', type: 'text', validation: [{ type: 'required', message: 'Required' }] }]
 *     }]
 *   }}
 *   onSubmit={(data) => console.log(data)}
 * />
 * ```
 */
export function FormBuilder({
  schema,
  onSubmit,
  onCancel,
  defaultValues = EMPTY_DEFAULTS,
  loading = false,
  className = '',
  ariaLabel,
  validators = EMPTY_VALIDATORS,
  onSubmitError,
  labels,
}: FormBuilderProps) {
  const t = { ...DEFAULT_FORM_BUILDER_LABELS, ...labels };
  const allFields = useMemo(
    () => schema.sections.flatMap((section) => section.fields),
    [schema.sections],
  );

  const defaultsKey = defaultsKeyOf(defaultValues);
  const computedDefaults = useMemo(() => {
    const defaults: Record<string, unknown> = { ...defaultValues };
    for (const field of allFields) {
      if (defaults[field.name] === undefined && field.defaultValue !== undefined) {
        defaults[field.name] = field.defaultValue;
      }
    }
    return defaults;
    // defaultsKey tracks defaultValues by content, not identity.
  }, [allFields, defaultsKey]);

  const {
    register,
    handleSubmit,
    watch,
    reset,
    formState: { errors, isSubmitting, submitCount },
  } = useForm({
    defaultValues: computedDefaults,
  });

  // Re-populate the form when defaults change after mount (e.g. async-loaded record).
  const mountedDefaults = useRef(computedDefaults);
  useEffect(() => {
    if (mountedDefaults.current === computedDefaults) return;
    mountedDefaults.current = computedDefaults;
    reset(computedDefaults);
  }, [computedDefaults, reset]);

  const [submitError, setSubmitError] = useState<string | null>(null);

  const watchedValues = watch();

  const buildValidation = (rules?: ValidationRule[]): RegisterOptions => {
    if (!rules || rules.length === 0) return {};

    const options: RegisterOptions = {};
    for (const rule of rules) {
      switch (rule.type) {
        case 'required':
          if (rule.value !== false) options.required = rule.message;
          break;
        case 'minLength':
          options.minLength = { value: Number(rule.value), message: rule.message };
          break;
        case 'maxLength':
          options.maxLength = { value: Number(rule.value), message: rule.message };
          break;
        case 'min':
          options.min = { value: Number(rule.value), message: rule.message };
          break;
        case 'max':
          options.max = { value: Number(rule.value), message: rule.message };
          break;
        case 'pattern': {
          // Never compile untrusted patterns unguarded: invalid or catastrophic
          // patterns are skipped (and logged) instead of crashing/hanging render.
          const compiled = compileSchemaPattern(rule.value);
          if (compiled.ok) {
            options.pattern = { value: compiled.regex, message: rule.message };
          } else {
            console.error(`[FormBuilder] Ignoring pattern rule: ${compiled.reason}`);
          }
          break;
        }
        case 'custom': {
          const name = String(rule.value ?? '');
          const validator = validators[name];
          if (!validator) {
            reportSchemaError(`No validator registered for custom rule "${name}"`);
            break;
          }
          const existing =
            typeof options.validate === 'object' && options.validate !== null
              ? options.validate
              : {};
          options.validate = {
            ...existing,
            [`custom:${name}`]: async (value: unknown, values: Record<string, unknown>) => {
              const result = await validator(value, values);
              return result === true ? true : typeof result === 'string' ? result : rule.message;
            },
          };
          break;
        }
        default:
          reportSchemaError(
            `Unknown validation rule type "${String((rule as { type: unknown }).type)}"`,
          );
      }
    }
    return options;
  };

  // Compile validation once per schema / validator-registry change, not on every
  // render. `custom` rules (L200) close over `validators`, so it is a dependency.
  const validationByField = useMemo(
    () => new Map(allFields.map((f) => [f.name, buildValidation(f.validation)])),
    [allFields, validators],
  );

  const isFieldVisible = (field: FormFieldSchema): boolean => isVisibleIn(field, watchedValues);

  /** Hidden (visibleWhen=false) fields must not leak stale values into the payload. */
  const withoutHiddenFields = (data: Record<string, unknown>): Record<string, unknown> => {
    const result = structuredCloneSafe(data);
    for (const field of allFields) {
      if (!isVisibleIn(field, data)) unsetPath(result, field.name);
    }
    return result;
  };

  // RHF also passes the submit event; forward it to keep the existing call shape.
  // A rejected onSubmit is caught and surfaced (role=alert) instead of becoming an
  // unhandled rejection; isSubmitting then clears so the submit button re-enables.
  const submitVisible = async (data: Record<string, unknown>, event?: React.BaseSyntheticEvent) => {
    setSubmitError(null);
    try {
      await (
        onSubmit as (
          d: Record<string, unknown>,
          e?: React.BaseSyntheticEvent,
        ) => void | Promise<void>
      )(withoutHiddenFields(data), event);
    } catch (err) {
      onSubmitError?.(err);
      setSubmitError(err instanceof Error && err.message ? err.message : t.submitError);
    }
  };

  const formRef = useRef<HTMLFormElement>(null);
  /** Focus the first enabled control registered under `name` (works for groups too). */
  const focusField = (name: string) => {
    const controls = Array.from(formRef.current?.elements ?? []) as HTMLElement[];
    controls
      .find((el) => el.getAttribute('name') === name && !(el as HTMLInputElement).disabled)
      ?.focus();
  };

  const errorSummaryHeadingId = `${useId()}-error-summary`;
  const errorSummaryItems = allFields.flatMap((field) => {
    const fieldError: { message?: unknown } | undefined = get(errors, field.name);
    if (!fieldError || !isFieldVisible(field)) return [];
    return [{ field, message: String(fieldError.message ?? '') }];
  });

  const renderField = (field: FormFieldSchema) => {
    if (!isFieldVisible(field)) return null;

    const fieldId = `field-${field.name}`;
    const errorId = `${fieldId}-error`;
    const helpId = `${fieldId}-help`;
    const error: { message?: unknown } | undefined = get(errors, field.name);
    const validation = validationByField.get(field.name) ?? {};

    const ariaDescribedBy =
      [field.helpText ? helpId : null, error ? errorId : null].filter(Boolean).join(' ') ||
      undefined;

    const commonProps = {
      id: fieldId,
      disabled: field.disabled || loading,
      readOnly: field.readOnly,
      'aria-invalid': !!error,
      'aria-describedby': ariaDescribedBy,
      'aria-required': validation.required ? true : undefined,
      className: `proctira-form__input ${error ? 'proctira-form__input--error' : ''}`,
    };

    const requiredMarker = validation.required ? (
      <span className="proctira-form__required" aria-hidden="true">
        {' '}
        *
      </span>
    ) : null;

    let input: React.ReactNode;

    switch (field.type) {
      case 'textarea':
        input = (
          <textarea
            {...commonProps}
            {...register(field.name, validation)}
            placeholder={field.placeholder}
            rows={4}
          />
        );
        break;

      case 'select':
        input = (
          <select {...commonProps} {...register(field.name, validation)}>
            <option value="">{field.placeholder ?? t.selectPlaceholder}</option>
            {field.options?.map((opt) => (
              <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                {opt.label}
              </option>
            ))}
          </select>
        );
        break;

      case 'radio':
        input = (
          <fieldset
            id={fieldId}
            className="proctira-form__radio-group"
            role="radiogroup"
            aria-labelledby={`${fieldId}-legend`}
            aria-describedby={ariaDescribedBy}
            aria-invalid={!!error}
            aria-required={validation.required ? true : undefined}
          >
            <legend id={`${fieldId}-legend`} className="proctira-form__legend">
              {field.label}
              {requiredMarker}
            </legend>
            {field.options?.map((opt) => (
              <label key={opt.value} className="proctira-form__radio-label">
                <input
                  type="radio"
                  value={opt.value}
                  disabled={opt.disabled || field.disabled || loading}
                  {...register(field.name, validation)}
                  className="proctira-form__radio-input"
                />
                {opt.label}
              </label>
            ))}
          </fieldset>
        );
        break;

      case 'checkbox':
        input = (
          <label className="proctira-form__checkbox-label" htmlFor={fieldId}>
            <input
              type="checkbox"
              {...commonProps}
              {...register(field.name, validation)}
              className="proctira-form__checkbox-input"
            />
            {field.label}
            {requiredMarker}
          </label>
        );
        break;

      case 'text':
      case 'email':
      case 'password':
      case 'number':
      case 'tel':
      case 'url':
      case 'date':
        input = (
          <input
            type={field.type}
            {...commonProps}
            {...register(field.name, validation)}
            placeholder={field.placeholder}
          />
        );
        break;

      default: {
        // PRC-M637: every FieldType has a renderer (compile-time check). A
        // schema from untyped JSON with any other type renders nothing rather
        // than a misleading plain <input>.
        const unsupported: never = field.type;
        if (typeof console !== 'undefined') {
          console.error(`FormBuilder: unsupported field type "${String(unsupported)}"`);
        }
        return null;
      }
    }

    return (
      <div
        key={field.name}
        className={`proctira-form__field ${field.className ?? ''}`}
        style={field.colSpan ? { gridColumn: `span ${field.colSpan}` } : undefined}
      >
        {field.type !== 'checkbox' && field.type !== 'radio' && (
          <label htmlFor={fieldId} className="proctira-form__label">
            {field.label}
            {requiredMarker}
          </label>
        )}
        {input}
        {field.helpText && (
          <p id={helpId} className="proctira-form__help">
            {field.helpText}
          </p>
        )}
        {error && (
          <p id={errorId} className="proctira-form__error" role="alert">
            {String(error.message ?? '')}
          </p>
        )}
      </div>
    );
  };

  return (
    <form
      ref={formRef}
      onSubmit={(e) => void handleSubmit(submitVisible)(e)}
      className={`proctira-form ${className}`}
      aria-label={ariaLabel ?? schema.title ?? 'Form'}
      noValidate
    >
      {schema.title && <h2 className="proctira-form__title">{schema.title}</h2>}
      {schema.description && <p className="proctira-form__description">{schema.description}</p>}

      {submitCount > 0 && errorSummaryItems.length > 0 && (
        <div
          className="proctira-form__error-summary"
          aria-labelledby={errorSummaryHeadingId}
          tabIndex={-1}
        >
          <h3 id={errorSummaryHeadingId} className="proctira-form__error-summary-title">
            {t.errorSummaryTitle}
          </h3>
          <ul>
            {errorSummaryItems.map(({ field, message }) => (
              <li key={field.name}>
                <a
                  href={`#field-${field.name}`}
                  onClick={(e) => {
                    e.preventDefault();
                    focusField(field.name);
                  }}
                >
                  {field.label}: {message}
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}

      {schema.sections.map((section, sectionIndex) => (
        <fieldset key={sectionIndex} className="proctira-form__section">
          <legend className="proctira-form__section-title">{section.title}</legend>
          {section.description && (
            <p className="proctira-form__section-description">{section.description}</p>
          )}
          <div className="proctira-form__fields">{section.fields.map(renderField)}</div>
        </fieldset>
      ))}

      {submitError && (
        <div className="proctira-form__submit-error" role="alert">
          {submitError}
        </div>
      )}

      <div className="proctira-form__actions">
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            disabled={loading || isSubmitting}
            className="proctira-form__cancel-btn"
          >
            {schema.cancelLabel ?? t.cancel}
          </button>
        )}
        <button
          type="submit"
          disabled={loading || isSubmitting}
          className="proctira-form__submit-btn"
          aria-busy={isSubmitting}
        >
          {isSubmitting ? t.submitting : (schema.submitLabel ?? t.submit)}
        </button>
      </div>
    </form>
  );
}
