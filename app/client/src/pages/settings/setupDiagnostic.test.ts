import { afterEach, expect, it, vi } from 'vitest';
import { loadControlRead } from './setupDiagnostic';

afterEach(() => { vi.unstubAllGlobals(); });

it('uses only the existing GET and rejects failed or malformed responses, even with a cached success body', async () => {
  const ok = { ok: true, target: 'c.s.migration_control_config', rows: 1 };
  const failed = { ok: false, target: ok.target, errorCode: 'BAD_REQUEST', error: 'Underlying read error' };
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(ok))
    .mockResolvedValueOnce(Response.json(failed))
    .mockResolvedValueOnce(Response.json(ok, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ ok: 'true', target: [] }))
    .mockResolvedValueOnce(Response.json({ ...ok, error: 'contradictory' }))
    .mockRejectedValueOnce(new Error('offline'));
  vi.stubGlobal('fetch', request);
  const signal = new AbortController().signal;
  expect(await loadControlRead(signal)).toEqual(ok);
  expect(await loadControlRead(signal)).toEqual(failed);
  for (let i = 0; i < 4; i++) expect((await loadControlRead(signal)).ok).toBe(false);
  expect(request).toHaveBeenCalledTimes(6);
  for (const [url, options] of request.mock.calls) {
    expect(url).toBe('/api/diag/control-read');
    expect(options?.method ?? 'GET').toBe('GET');
    expect(options?.body).toBeUndefined();
    expect(options?.signal).toBe(signal);
  }
});
