'use client';

import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

import { HOSTING_REGIONS } from '@/lib/hosting-regions';

import { createTenantAction, type CreateTenantState } from '../actions';

const initialState: CreateTenantState = {};

export function NewTenantForm() {
  const [state, formAction] = useActionState(createTenantAction, initialState);

  return (
    <form className="grid gap-4 sm:grid-cols-2" action={formAction} noValidate>
      {state.error && (
        <Alert variant="destructive" className="sm:col-span-2" role="alert">
          <AlertDescription>{state.error}</AlertDescription>
        </Alert>
      )}

      <Field name="name" label="Display name" required state={state} />
      <Field
        name="slug"
        label="Slug"
        required
        state={state}
        hint="Lowercase letters, digits, hyphens. Used in URLs."
      />
      <Field name="adminFirstName" label="Tenant admin first name" required state={state} />
      <Field name="adminLastName" label="Tenant admin last name" required state={state} />
      <Field
        name="contactEmail"
        label="Tenant admin email"
        type="email"
        required
        state={state}
        hint="The school's first administrator signs in with this address."
      />
      <Field
        name="adminPassword"
        label="Temporary password"
        type="password"
        autoComplete="new-password"
        required
        state={state}
        hint="At least 12 characters. Share it with the admin securely; it must be changed at first sign-in."
      />
      <PlanField state={state} />
      <RegionField state={state} />

      <div className="sm:col-span-2 flex justify-end pt-2">
        <SubmitButton />
      </div>
    </form>
  );
}

function Field({
  name,
  label,
  type = 'text',
  required,
  defaultValue,
  hint,
  autoComplete,
  state,
}: {
  name: string;
  label: string;
  type?: string;
  required?: boolean;
  defaultValue?: string;
  hint?: string;
  autoComplete?: string;
  state: CreateTenantState;
}) {
  const error = state.fieldErrors?.[name];
  return (
    <div className="space-y-1.5">
      <Label htmlFor={name}>
        {label}
        {required && <span className="text-destructive"> *</span>}
      </Label>
      <Input
        id={name}
        name={name}
        type={type}
        required={required}
        defaultValue={defaultValue}
        autoComplete={autoComplete}
        aria-invalid={Boolean(error)}
      />
      {hint && !error && <p className="text-xs text-muted-foreground">{hint}</p>}
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

function PlanField({ state }: { state: CreateTenantState }) {
  const error = state.fieldErrors?.plan;
  return (
    <div className="space-y-1.5">
      <Label htmlFor="plan">
        Plan<span className="text-destructive"> *</span>
      </Label>
      <Select name="plan" defaultValue="pilot">
        <SelectTrigger id="plan">
          <SelectValue placeholder="Select a plan" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="pilot">Pilot</SelectItem>
          <SelectItem value="standard">Standard</SelectItem>
          <SelectItem value="enterprise">Enterprise</SelectItem>
        </SelectContent>
      </Select>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

function RegionField({ state }: { state: CreateTenantState }) {
  const error = state.fieldErrors?.region;
  return (
    <div className="space-y-1.5">
      <Label htmlFor="region">
        Hosting region<span className="text-destructive"> *</span>
      </Label>
      <Select name="region" required>
        <SelectTrigger id="region" aria-invalid={Boolean(error) || undefined}>
          <SelectValue placeholder="Select a hosting region" />
        </SelectTrigger>
        <SelectContent>
          {HOSTING_REGIONS.map((region) => (
            <SelectItem key={region.value} value={region.value}>
              {region.label} · {region.value}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!error && (
        <p className="text-xs text-muted-foreground">
          Choose the region where this tenant&apos;s data is stored.
        </p>
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending}>
      {pending ? 'Provisioning…' : 'Provision tenant'}
    </Button>
  );
}
