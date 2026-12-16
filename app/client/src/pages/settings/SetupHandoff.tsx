import { Link } from 'react-router';
import { Disclosure } from '../../components/Disclosure';
import { useCatalog } from '../../context/CatalogProvider';
import { handoff, readIdentities, type checkSnapshot, type setupIssue } from './handoff.pure';
import { handoffCopy as copy, setupIssues } from './handoffCopy';

const primary = 'inline-block rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground';
const link = 'font-medium underline underline-offset-4';

function Destination({ action }: { action: ReturnType<typeof handoff> }) {
  switch (action) {
    case 'wait': return null;
    case 'resolve-access': return <a className={primary} href="#app-access">{copy.access}</a>;
    case 'review-version': return <a className={primary} href={copy.upgrade}>{copy.version}</a>;
    default: return <Link className={primary} to="/overview">
      {action === 'continue' ? copy.continue : action === 'review-assessment' ? copy.assessment : copy.status}
    </Link>;
  }
}

export function SetupHandoff({ issue, hasPlan, disposition, identities }: {
  issue: ReturnType<typeof setupIssue> | ReturnType<typeof checkSnapshot>;
  hasPlan: boolean;
  disposition: unknown;
  identities: ReturnType<typeof readIdentities>;
}) {
  const { catalog, schema, user } = useCatalog();
  const action = handoff(issue ? setupIssues[issue][0] : 'ready', hasPlan);
  const message = issue ? setupIssues[issue][1] : hasPlan ? copy.prepared
    : disposition === 'EMPTY' ? copy.empty : disposition === 'NOT_ASSESSED' ? copy.first : copy.unplanned;

  return (
    <section className="min-w-0 space-y-3 rounded-xl border bg-card p-4 text-sm text-card-foreground [overflow-wrap:anywhere]">
      <div role="status" className="space-y-1">
        <h2 className="text-lg font-semibold">{action === 'continue' ? copy.preparedTitle : copy.title}</h2>
        <p><code>{catalog}.{schema}</code> · {message}</p>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Destination action={action} />
        <Link className={link} to="/runs">Activity</Link>
        <Link className={link} to="/freeze">Inspect workloads</Link>
      </div>
      <p className="text-xs text-muted-foreground">{copy.readOnly}</p>
      <dl className="grid gap-2 border-t pt-3 text-xs sm:grid-cols-3">
        <div>
          <dt>App · reads migration records</dt>
          <dd className="font-mono">{identities.app ?? 'Not verified'}</dd>
        </div>
        <div>
          <dt>Signed in · installer grants use your rights</dt>
          <dd className="font-mono">{user || 'Not verified'}</dd>
        </div>
        <div>
          <dt>{copy.jobIdentity}</dt>
          <dd className="font-mono">{identities.mixed ? 'Multiple identities' : identities.jobs ?? 'Not verified'}</dd>
          {identities.jobs && <dd className="text-muted-foreground">{copy.jobCoverage}</dd>}
        </div>
      </dl>
      <p className="text-xs text-muted-foreground">{copy.versions}{' '}
        {action !== 'review-version' && <a className={link} href={copy.upgrade}>{copy.version}</a>}
      </p>
      <Disclosure title={copy.install} layer="setup">
        <div className="space-y-2">
          <p>{copy.setup}</p>
          <p>{copy.timing}</p>
          <p>{copy.scopes}</p>
          <p>{copy.filters}</p>
          <p>{copy.pilot}</p>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            <a className={link} href={copy.workspace}>Workspace installation</a>
            <a className={link} href={copy.cli}>CLI alternative</a>
          </div>
        </div>
      </Disclosure>
    </section>
  );
}
