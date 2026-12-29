'use client';

/**
 * PR-B6: staff statutory profile (UAN, ESI IP, PAN, EPF/EPS/ESI/PT/TDS switches) and the
 * tax declaration for one tax year. Roles that may only read see the identifiers masked
 * and the form read-only. Needs CA verification.
 */
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { Button, FormField, Input } from '@proctira/ui/components';
import { useHydrated } from '@/hooks/useHydrated';
import type { StaffStatutoryProfile, StaffTaxDeclaration } from '@/lib/api/staff';

import {
  saveStatutoryProfileAction,
  saveTaxDeclarationAction,
} from '../payroll/statutory-settings/actions';

type Gender = '' | 'female' | 'male' | 'other';

function rupees(c: number | undefined): string {
  if (!c) return '';
  return c % 100 === 0 ? String(c / 100) : (c / 100).toFixed(2);
}

function Check({
  id,
  label,
  checked,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled: boolean;
}) {
  return (
    <div className="flex items-center gap-2">
      <input
        id={id}
        type="checkbox"
        className="h-4 w-4"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
      />
      <label htmlFor={id} className="text-sm text-foreground">
        {label}
      </label>
    </div>
  );
}

export function StatutoryProfileForm({
  staffId,
  profile,
  declaration,
  taxYear,
  canEdit,
}: {
  staffId: string;
  profile: StaffStatutoryProfile | null;
  declaration: StaffTaxDeclaration | null;
  taxYear: string;
  canEdit: boolean;
}) {
  const router = useRouter();
  const hydrated = useHydrated();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null);
  const disabled = !hydrated || pending || !canEdit;
  const [p, setP] = useState({
    uan: profile?.uan ?? '',
    esiIpNumber: profile?.esiIpNumber ?? '',
    pan: profile?.pan ?? '',
    pfEnrolled: profile?.pfEnrolled ?? false,
    epsEligible: profile?.epsEligible ?? true,
    isPwd: profile?.isPwd ?? false,
    gender: (profile?.gender ?? '') as Gender,
    ptStateCode: profile?.ptStateCode ?? '',
    taxRegime: profile?.taxRegime ?? ('new' as 'new' | 'old'),
  });
  const [d, setD] = useState({
    sec80c: rupees(declaration?.sec80cCents),
    sec80d: rupees(declaration?.sec80dCents),
    hraExempt: rupees(declaration?.hraExemptCents),
    other: rupees(declaration?.otherCents),
    previousEmployerIncome: rupees(declaration?.previousEmployerIncomeCents),
    previousEmployerTds: rupees(declaration?.previousEmployerTdsCents),
  });

  function saveProfile(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage(null);
    startTransition(async () => {
      const r = await saveStatutoryProfileAction(staffId, p);
      setMessage({ kind: r.status === 'error' ? 'error' : 'ok', text: r.message ?? '' });
      if (r.status !== 'error') router.refresh();
    });
  }

  function saveDeclaration(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setMessage(null);
    startTransition(async () => {
      const r = await saveTaxDeclarationAction(staffId, taxYear, d);
      setMessage({ kind: r.status === 'error' ? 'error' : 'ok', text: r.message ?? '' });
      if (r.status !== 'error') router.refresh();
    });
  }

  const masked = profile?.identifiersMasked ?? false;

  return (
    <div
      className="space-y-6"
      data-testid="statutory-profile"
      data-hydrated={hydrated ? 'true' : 'false'}
    >
      {!profile ? (
        <p className="text-sm text-muted-foreground" role="status">
          No statutory profile yet. Payroll applies no EPF, ESI, PT or TDS to this staff member
          until one is saved.
        </p>
      ) : null}
      {masked ? (
        <p className="text-xs text-muted-foreground">
          Identifiers are masked for your role; only HR officers and administrators see them in
          full.
        </p>
      ) : null}
      <form
        onSubmit={saveProfile}
        className="grid gap-3 sm:grid-cols-3"
        aria-label="Statutory profile"
      >
        <FormField id="st-uan" label="UAN (12 digits)">
          <Input
            id="st-uan"
            value={p.uan}
            inputMode="numeric"
            autoComplete="off"
            onChange={(e) => setP({ ...p, uan: e.target.value })}
            disabled={disabled || masked}
          />
        </FormField>
        <FormField id="st-ip" label="ESI IP number (10 digits)">
          <Input
            id="st-ip"
            value={p.esiIpNumber}
            inputMode="numeric"
            autoComplete="off"
            onChange={(e) => setP({ ...p, esiIpNumber: e.target.value })}
            disabled={disabled || masked}
          />
        </FormField>
        <FormField id="st-pan" label="PAN">
          <Input
            id="st-pan"
            value={p.pan}
            autoComplete="off"
            maxLength={10}
            className="uppercase"
            onChange={(e) => setP({ ...p, pan: e.target.value })}
            disabled={disabled || masked}
          />
        </FormField>
        <FormField id="st-regime" label="Income-tax regime">
          <select
            id="st-regime"
            className="flex h-11 min-h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
            value={p.taxRegime}
            onChange={(e) => setP({ ...p, taxRegime: e.target.value === 'old' ? 'old' : 'new' })}
            disabled={disabled}
          >
            <option value="new">New regime (default)</option>
            <option value="old">Old regime</option>
          </select>
        </FormField>
        <FormField id="st-pt-state" label="PT state code" hint="Two letters; blank = no PT.">
          <Input
            id="st-pt-state"
            value={p.ptStateCode}
            maxLength={2}
            className="uppercase"
            onChange={(e) => setP({ ...p, ptStateCode: e.target.value })}
            disabled={disabled}
          />
        </FormField>
        <FormField id="st-gender" label="Gender (for a gender-specific PT slab only)">
          <select
            id="st-gender"
            className="flex h-11 min-h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
            value={p.gender}
            onChange={(e) => setP({ ...p, gender: e.target.value as Gender })}
            disabled={disabled}
          >
            <option value="">Not recorded</option>
            <option value="female">Female</option>
            <option value="male">Male</option>
            <option value="other">Other</option>
          </select>
        </FormField>
        <div className="space-y-2 sm:col-span-3">
          <Check
            id="st-pf"
            label="EPF member"
            checked={p.pfEnrolled}
            onChange={(v) => setP({ ...p, pfEnrolled: v })}
            disabled={disabled}
          />
          <Check
            id="st-eps"
            label="EPS eligible"
            checked={p.epsEligible}
            onChange={(v) => setP({ ...p, epsEligible: v })}
            disabled={disabled}
          />
          <Check
            id="st-pwd"
            label="Person with disability (ESI wage limit Rs 25,000)"
            checked={p.isPwd}
            onChange={(v) => setP({ ...p, isPwd: v })}
            disabled={disabled}
          />
        </div>
        {canEdit ? (
          <div className="sm:col-span-3">
            <Button type="submit" disabled={disabled || masked}>
              {pending ? 'Saving…' : 'Save statutory profile'}
            </Button>
          </div>
        ) : null}
      </form>

      <form
        onSubmit={saveDeclaration}
        className="grid gap-3 sm:grid-cols-3"
        aria-label={`Tax declaration ${taxYear}`}
      >
        <h3 className="text-sm font-semibold text-foreground sm:col-span-3">
          Tax declaration {taxYear} (₹ for the year; old regime uses 80C/80D/HRA/other)
        </h3>
        {(
          [
            ['sec80c', '80C (excluding employee EPF, which is added)'],
            ['sec80d', '80D'],
            ['hraExempt', 'HRA exemption'],
            ['other', 'Other deductions'],
            ['previousEmployerIncome', 'Previous employer income'],
            ['previousEmployerTds', 'Previous employer TDS'],
          ] as const
        ).map(([key, label]) => (
          <FormField key={key} id={`st-decl-${key}`} label={label}>
            <Input
              id={`st-decl-${key}`}
              inputMode="decimal"
              value={d[key]}
              onChange={(e) => setD({ ...d, [key]: e.target.value })}
              disabled={disabled}
            />
          </FormField>
        ))}
        {canEdit ? (
          <div className="sm:col-span-3">
            <Button type="submit" variant="outline" disabled={disabled}>
              {pending ? 'Saving…' : 'Save tax declaration'}
            </Button>
          </div>
        ) : null}
      </form>

      {message ? (
        <p
          className={
            message.kind === 'error' ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'
          }
          role={message.kind === 'error' ? 'alert' : 'status'}
        >
          {message.text}
        </p>
      ) : null}
    </div>
  );
}
