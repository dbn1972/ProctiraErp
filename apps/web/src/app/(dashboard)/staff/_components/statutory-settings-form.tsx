'use client';

/**
 * PR-B6: payroll statutory settings editor. Saving always appends a new version that
 * applies from the chosen month; earlier versions stay as they were.
 */
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { Button, FormField, Input, Textarea } from '@proctira/ui/components';
import { useHydrated } from '@/hooks/useHydrated';

import { appendStatutorySettingsAction } from '../payroll/statutory-settings/actions';
import type {
  PtStateInput,
  SlabRowInput,
  StatutorySettingsFormInput,
} from '../payroll/statutory-settings/settings-form-model';

const EMPTY_ROW: SlabRowInput = {
  fromRupees: '',
  toRupees: '',
  amountRupees: '',
  februaryRupees: '',
};

function CheckboxField({
  id,
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled: boolean;
}) {
  return (
    <div className="flex items-start gap-2">
      <input
        id={id}
        type="checkbox"
        className="mt-1 h-4 w-4"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
        aria-describedby={hint ? `${id}-hint` : undefined}
      />
      <div>
        <label htmlFor={id} className="text-sm font-medium text-foreground">
          {label}
        </label>
        {hint ? (
          <p id={`${id}-hint`} className="text-xs text-muted-foreground">
            {hint}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function StatutorySettingsForm({ initial }: { initial: StatutorySettingsFormInput }) {
  const router = useRouter();
  const hydrated = useHydrated();
  const [pending, startTransition] = useTransition();
  const [form, setForm] = useState<StatutorySettingsFormInput>(initial);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const disabled = !hydrated || pending;

  const set = <K extends keyof StatutorySettingsFormInput>(
    k: K,
    v: StatutorySettingsFormInput[K],
  ) => setForm((f) => ({ ...f, [k]: v }));
  const setState = (i: number, next: PtStateInput) =>
    set(
      'ptStates',
      form.ptStates.map((s, j) => (j === i ? next : s)),
    );

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setSuccess(null);
    startTransition(async () => {
      const result = await appendStatutorySettingsAction(form);
      if (result.status === 'error') {
        setError(result.message ?? 'Failed to save');
        return;
      }
      setSuccess(result.message ?? 'Saved.');
      router.refresh();
    });
  }

  return (
    <form
      onSubmit={onSubmit}
      className="space-y-6"
      data-testid="statutory-settings-form"
      data-hydrated={hydrated ? 'true' : 'false'}
    >
      <FormField
        id="statutory-effective"
        label="Applies from (month)"
        required
        hint="Payroll months starting on or after this month use these settings."
      >
        <Input
          id="statutory-effective"
          type="month"
          value={form.effectiveMonth}
          onChange={(e) => set('effectiveMonth', e.target.value)}
          required
          disabled={disabled}
        />
      </FormField>

      <fieldset className="space-y-3">
        <legend className="text-sm font-semibold text-foreground">Professional Tax slabs</legend>
        <p className="text-xs text-muted-foreground">
          Enter your state&apos;s table from the state notification. Rows are monthly gross in whole
          rupees; leave the last &quot;to&quot; blank for &quot;and above&quot;. No state&apos;s
          rates are built in.
        </p>
        {form.ptStates.length === 0 ? (
          <p
            className="text-sm text-muted-foreground"
            role="status"
            data-testid="pt-not-configured"
          >
            PT not configured: add your state&apos;s slab table.
          </p>
        ) : null}
        {form.ptStates.map((state, i) => (
          <div key={i} className="space-y-2 rounded-md border border-border p-3">
            <div className="flex flex-wrap items-end gap-2">
              <FormField id={`pt-state-${i}`} label="State code">
                <Input
                  id={`pt-state-${i}`}
                  value={state.stateCode}
                  maxLength={2}
                  className="w-20 uppercase"
                  onChange={(e) => setState(i, { ...state, stateCode: e.target.value })}
                  disabled={disabled}
                />
              </FormField>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  set(
                    'ptStates',
                    form.ptStates.filter((_, j) => j !== i),
                  )
                }
                disabled={disabled}
              >
                Remove state
              </Button>
            </div>
            <table className="w-full text-sm" aria-label={`PT slabs ${state.stateCode || i + 1}`}>
              <thead>
                <tr className="text-start text-xs text-muted-foreground">
                  <th scope="col">From ₹</th>
                  <th scope="col">To ₹ (blank = and above)</th>
                  <th scope="col">PT per month ₹</th>
                  <th scope="col">February ₹ (optional)</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {state.slabs.map((row, r) => {
                  const setRow = (patch: Partial<SlabRowInput>) =>
                    setState(i, {
                      ...state,
                      slabs: state.slabs.map((x, k) => (k === r ? { ...x, ...patch } : x)),
                    });
                  const label = `${state.stateCode || 'state'} row ${r + 1}`;
                  return (
                    <tr key={r}>
                      <td>
                        <Input
                          aria-label={`${label} from`}
                          inputMode="numeric"
                          value={row.fromRupees}
                          onChange={(e) => setRow({ fromRupees: e.target.value })}
                          disabled={disabled}
                        />
                      </td>
                      <td>
                        <Input
                          aria-label={`${label} to`}
                          inputMode="numeric"
                          value={row.toRupees}
                          onChange={(e) => setRow({ toRupees: e.target.value })}
                          disabled={disabled}
                        />
                      </td>
                      <td>
                        <Input
                          aria-label={`${label} PT amount`}
                          inputMode="decimal"
                          value={row.amountRupees}
                          onChange={(e) => setRow({ amountRupees: e.target.value })}
                          disabled={disabled}
                        />
                      </td>
                      <td>
                        <Input
                          aria-label={`${label} February amount`}
                          inputMode="decimal"
                          value={row.februaryRupees}
                          onChange={(e) => setRow({ februaryRupees: e.target.value })}
                          disabled={disabled}
                        />
                      </td>
                      <td>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={`Remove ${label}`}
                          onClick={() =>
                            setState(i, { ...state, slabs: state.slabs.filter((_, k) => k !== r) })
                          }
                          disabled={disabled}
                        >
                          Remove
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setState(i, { ...state, slabs: [...state.slabs, { ...EMPTY_ROW }] })}
              disabled={disabled}
            >
              Add slab
            </Button>
          </div>
        ))}
        <Button
          type="button"
          variant="outline"
          onClick={() =>
            set('ptStates', [...form.ptStates, { stateCode: '', slabs: [{ ...EMPTY_ROW }] }])
          }
          disabled={disabled}
        >
          Add state PT table
        </Button>
      </fieldset>

      <fieldset className="grid gap-3 sm:grid-cols-2">
        <legend className="text-sm font-semibold text-foreground">EPF</legend>
        <CheckboxField
          id="epf-restrict"
          label="Restrict EPF to the wage ceiling"
          hint="When off, EPF is on full Basic + DA; EPS stays capped."
          checked={form.epfRestrictToCeiling}
          onChange={(v) => set('epfRestrictToCeiling', v)}
          disabled={disabled}
        />
        <FormField id="epf-code" label="EPF establishment code">
          <Input
            id="epf-code"
            value={form.epfEstablishmentCode}
            onChange={(e) => set('epfEstablishmentCode', e.target.value)}
            disabled={disabled}
          />
        </FormField>
      </fieldset>

      <fieldset className="grid gap-3 sm:grid-cols-2">
        <legend className="text-sm font-semibold text-foreground">ESI</legend>
        <CheckboxField
          id="esi-applicable"
          label="ESI applies to this school"
          hint="Schools are covered only where the state has extended the ESI Act. Off by default."
          checked={form.esiApplicable}
          onChange={(v) => set('esiApplicable', v)}
          disabled={disabled}
        />
        <FormField id="esi-code" label="ESI employer code">
          <Input
            id="esi-code"
            inputMode="numeric"
            value={form.esiEmployerCode}
            onChange={(e) => set('esiEmployerCode', e.target.value)}
            disabled={disabled}
          />
        </FormField>
      </fieldset>

      <fieldset className="grid gap-3 sm:grid-cols-2">
        <legend className="text-sm font-semibold text-foreground">TDS on salary</legend>
        <FormField id="tds-tan" label="TAN">
          <Input
            id="tds-tan"
            value={form.tdsTan}
            maxLength={10}
            onChange={(e) => set('tdsTan', e.target.value)}
            disabled={disabled}
          />
        </FormField>
        <FormField id="tds-name" label="Deductor name">
          <Input
            id="tds-name"
            value={form.tdsDeductorName}
            onChange={(e) => set('tdsDeductorName', e.target.value)}
            disabled={disabled}
          />
        </FormField>
      </fieldset>

      <fieldset className="grid gap-3 sm:grid-cols-2">
        <legend className="text-sm font-semibold text-foreground">Bonus</legend>
        <CheckboxField
          id="bonus-applicable"
          label="Payment of Bonus Act applies"
          hint="Off by default: educational institutions may be excluded. Your CA should confirm."
          checked={form.bonusApplicable}
          onChange={(v) => set('bonusApplicable', v)}
          disabled={disabled}
        />
        <FormField id="bonus-rate" label="Bonus rate %">
          <Input
            id="bonus-rate"
            inputMode="decimal"
            value={form.bonusRatePercent}
            onChange={(e) => set('bonusRatePercent', e.target.value)}
            disabled={disabled}
          />
        </FormField>
      </fieldset>

      <FormField id="statutory-note" label="Note (why this change)">
        <Textarea
          id="statutory-note"
          rows={2}
          maxLength={500}
          value={form.note}
          onChange={(e) => set('note', e.target.value)}
          disabled={disabled}
        />
      </FormField>

      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      {success ? (
        <p className="text-sm text-muted-foreground" role="status">
          {success}
        </p>
      ) : null}
      <Button type="submit" disabled={disabled}>
        {pending ? 'Saving…' : 'Save as new version'}
      </Button>
    </form>
  );
}
