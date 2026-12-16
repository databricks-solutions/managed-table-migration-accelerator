import { useEffect, useMemo, useState } from 'react';
import { sql } from '@databricks/appkit-ui/js';
import { inspection, readWaveReview, reviewTarget, type WaveReview, type WaveSelection } from '../lib/reviewScope.pure';
import { fetchWaveReview } from '../lib/reviewWaveIntent';
import { useMigrationQuery } from './useMigrationQuery';

/** One mounted reader per deliberate review, including the final recheck.
 * Never keep a previous result while a new snapshot loads. */
export function useConvertPreflight(selected: WaveSelection): WaveReview | null {
  const plan = useMigrationQuery('current_plan', {});
  const waves = useMigrationQuery('wave_plan_status', {});
  const members = useMigrationQuery('wave_members', { wave_id: sql.string(selected.wave_id) });
  const scope = useMigrationQuery('preflight_scope', {
    target_wave_id: sql.string(selected.wave_id),
    target_full_name: sql.string(''), target_catalog: sql.string(''), target_schema: sql.string(''),
  });
  const roots = useMigrationQuery('schema_locations', {});
  const { plan_run_id, wave_id, bucket } = selected;
  const key = JSON.stringify([plan_run_id, wave_id, bucket]);
  const required = [plan, waves, members, scope, roots];
  const failed = required.some((q) => q.error != null || q.errorCode != null);
  // Before AppKit retains a new key, its idle snapshot is loading=false,
  // data=null. A completed empty SQL result, by contrast, is an array.
  const loading = required.some((q) => q.loading !== false || q.data == null);
  const matched = useMemo(() => !!reviewTarget({ plan_run_id, wave_id, bucket }, plan.data, waves.data),
    [plan_run_id, wave_id, bucket, plan.data, waves.data]);
  const check = !failed && !loading && matched;
  const [result, setResult] = useState<{ key: string; data: unknown; failed: boolean }>();
  useEffect(() => {
    if (!check) return;
    const ctrl = new AbortController();
    void fetchWaveReview(wave_id, ctrl.signal).then(
      (data) => { if (!ctrl.signal.aborted) setResult({ key, data, failed: false }); },
      () => { if (!ctrl.signal.aborted) setResult({ key, data: null, failed: true }); },
    );
    return () => ctrl.abort();
  }, [check, key, wave_id]);

  return useMemo(() => {
    if (failed || (result?.key === key && result.failed)) return inspection('read');
    if (loading) return null;
    if (!matched) return inspection('plan');
    if (result?.key !== key) return null;
    return readWaveReview({
      selected: { plan_run_id, wave_id, bucket }, current: plan.data, summaries: waves.data,
      members: members.data, scope: scope.data, roots: roots.data, report: result.data,
    });
  }, [failed, loading, matched, result, key, plan_run_id, wave_id, bucket, plan.data, waves.data, members.data, scope.data, roots.data]);
}
