import { DataSurface } from '../../components/DataSurface';
import { useMigrationQuery } from '../../hooks/useMigrationQuery';
import { LABEL_COPY } from '../../lib/sectionCopy';
import { historicalGates } from './historicalGates.pure';

const verdictText = { PASS: 'Passed then', FAIL: 'Failed then', UNKNOWN: 'Unknown' };

export function HistoricalGates({ plan, wave }: { plan: string; wave: string }) {
  const result = useMigrationQuery('wave_gate_latest', {});
  const renderChecks = (rows: NonNullable<typeof result.data>) => (
    <dl className="divide-y">
      {historicalGates(rows, plan, wave).map(({ kind, label, verdict, source, observedAt }) => (
        <div key={kind} className="flex flex-wrap gap-x-2 gap-y-1 py-1.5">
          <dt className="font-medium">{label}</dt>
          <dd>
            {verdictText[verdict]}
            {source ? (
              <> · {source === '04_convert' ? 'Execution' : 'Advisory preview'} <code>{source}</code></>
            ) : null}
            {observedAt ? <> · Observed {observedAt}</> : source ? ' · Time unknown' : null}
          </dd>
        </div>
      ))}
    </dl>
  );

  return (
    <details className="rounded-lg border bg-card text-xs text-card-foreground">
      <summary className="cursor-pointer px-3 py-2 font-medium">{LABEL_COPY.pastChecks}</summary>
      <div className="space-y-2 border-t p-3 select-text [overflow-wrap:anywhere]">
        <p>Plan <code>{plan}</code> · Wave <code>{wave}</code></p>
        <p>Past checks and scans do not show whether conversion is safe now.</p>
        <DataSurface result={result} emptyTitle="Unknown" emptyRender={() => renderChecks([])} skeletonRows={1}>
          {renderChecks}
        </DataSurface>
      </div>
    </details>
  );
}
