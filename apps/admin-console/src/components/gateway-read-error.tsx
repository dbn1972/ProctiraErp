import { XCircle } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';

interface GatewayReadErrorProps {
  /** Error message from the API client; renders nothing when absent. */
  error?: string;
  className?: string;
}

/**
 * PRC-H005: the gateway answered but refused or failed the read. The screen must say so
 * instead of showing empty lists or zero counts that look like live data.
 */
export function GatewayReadError({ error, className = 'mb-6' }: GatewayReadErrorProps) {
  if (!error) return null;
  return (
    <Alert variant="destructive" className={className} data-testid="gateway-read-error">
      <XCircle className="h-4 w-4" aria-hidden="true" />
      <AlertTitle>Live data unavailable</AlertTitle>
      <AlertDescription>{error}</AlertDescription>
    </Alert>
  );
}
