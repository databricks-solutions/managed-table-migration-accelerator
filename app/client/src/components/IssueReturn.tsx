import { Link, useLocation } from 'react-router';
import { useIssueOrigin } from '../hooks/useIssueOrigin';
import { useMigrationQuery } from '../hooks/useMigrationQuery';
import { focusHref } from '../lib/focus.pure';
import { isIssuePath, issueReturnHref, type IssueOrigin } from '../lib/issueOrigin.pure';

const link = 'font-medium underline underline-offset-4';

export function IssueHighlight({ children }: { children: string }) {
  return <mark className="select-text rounded bg-[var(--info-bg)] px-1 font-mono text-[var(--info-foreground)]">{children}</mark>;
}

export function IssueReturn() {
  const { pathname } = useLocation();
  const origin = useIssueOrigin();
  const { plan, wave, focus, table } = origin;
  if (!isIssuePath(pathname) || !(plan || wave || focus || table)) return null;
  return (
    <aside aria-label="Issue context" className="mb-4 space-y-1 rounded-lg border bg-card px-3 py-2 text-sm text-card-foreground [overflow-wrap:anywhere]">
      {table && <p>
        Highlighted table: <IssueHighlight>{table}</IssueHighlight>.
        {' '}This highlight does not change the scope of a job.
      </p>}
      {plan && wave ? <GroupReturn origin={origin} /> : wave ? <Unverified /> : (
        <p>
          {plan && <>From plan <code>{plan}</code> · </>}
          <Link className={link} to={focusHref(focus ?? null)}>
            {focus ? `Return to ${focus}` : 'View current recommendation'}
          </Link>
        </p>
      )}
    </aside>
  );
}

function Unverified({ changed = false }: { changed?: boolean }) {
  return <p role="status">
    {changed ? 'The plan changed since this link was created.' : 'We cannot verify the original group in the current plan.'}{' '}
    <Link className={link} to="/overview">View current recommendation</Link>
  </p>;
}

/** Only a link naming a group needs more data. Never use retained rows during a refresh or failure. */
function GroupReturn({ origin }: { origin: IssueOrigin }) {
  const plans = useMigrationQuery('current_plan', {});
  const waves = useMigrationQuery('wave_plan_status', {});
  if (plans.error !== null || waves.error !== null || plans.errorCode || waves.errorCode) return <Unverified />;
  if (plans.loading || waves.loading) return <p role="status">Checking the original group…</p>;
  if (plans.loading !== false || waves.loading !== false) return <Unverified />;
  const current = plans.data?.length === 1 ? plans.data[0]?.plan_run_id : null;
  if (typeof current === 'string' && current.trim() && current !== origin.plan) return <Unverified changed />;
  const href = issueReturnHref(origin, plans.data, waves.data);
  return href ? <Link className={link} to={href}>Return to this group · {origin.wave}</Link> : <Unverified />;
}
