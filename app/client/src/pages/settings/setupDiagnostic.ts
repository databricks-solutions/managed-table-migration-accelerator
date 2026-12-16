import { useEffect, useState } from 'react';
import type { ControlReadDiag } from './handoff.pure';

/** The endpoint returns HTTP 200 even for a denied read. Preserve its statement
 * error separately from transport failures and never accept a partial success. */
export async function loadControlRead(signal: AbortSignal): Promise<ControlReadDiag> {
  try {
    const res = await fetch('/api/diag/control-read', { headers: { accept: 'application/json' }, signal });
    if (!res.ok) throw new Error(`Read diagnostic returned HTTP ${res.status}`);
    const data = await res.json() as Partial<ControlReadDiag> | null;
    if (typeof data?.ok !== 'boolean' || typeof data.target !== 'string' || !data.target
      || (data.ok && data.rows !== 0 && data.rows !== 1)
      || (data.ok && (data.error != null || data.errorCode != null))
      || (data.error != null && typeof data.error !== 'string')
      || (data.errorCode != null && typeof data.errorCode !== 'string')) {
      throw new Error('Incomplete read diagnostic');
    }
    return { ...data, ok: data.ok, target: data.target };
  } catch (e) {
    return { ok: false, target: 'migration_control_config', errorCode: 'FETCH',
      error: e instanceof Error ? e.message : String(e) };
  }
}

export function useSetupDiagnostic(refreshToken: string) {
  const [result, setResult] = useState<{ token: string; diag: ControlReadDiag } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void loadControlRead(controller.signal).then((diag) => {
      if (!controller.signal.aborted) setResult({ token: refreshToken, diag });
    });
    return () => controller.abort();
  }, [refreshToken]);
  return result?.token === refreshToken ? result.diag : null;
}
