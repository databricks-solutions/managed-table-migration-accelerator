import { readFileSync } from 'node:fs';
import type { ComponentProps, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PlanConfirmDialog } from '../../components/PlanConfirmDialog';
import { requestText, type PermissionsView, type ViewLine } from '../../lib/permissionsPanel.pure';
import { copyViolations, lengthViolations } from '../../lib/copyRules.pure';
import type { Identity, PlanLine, RightsReport } from '../../lib/provision.pure';
import { DIALOG_COPY } from '../../lib/sectionCopy';
import { GrantsPanel } from './GrantsPanel';
import { INSTALLER_COPY } from './installerCopy';
import { PermissionsPanel } from './PermissionsPanel';
import type { AppGrantsPlan, GrantsPlan } from './useAppGrantsPlan';

const fixture = JSON.parse(readFileSync(
  new URL('../../../../../backend/src/tests/fixtures/provision_cases.json', import.meta.url), 'utf8',
)) as {
  drift: { name: string; current: Identity; report: RightsReport; drift: string | null }[];
  handback: { name: string; plan: Omit<PermissionsView['handback'], 'plan_id'>; plan_id: string }[];
  sql: { line: PlanLine };
};

// Node SSR doesn't run the two read effects. Supply their loaded view, error and
// request key at the panel's first three null state slots. Keep real callbacks.
const loaded = vi.hoisted(() => [] as unknown[]);
vi.mock('react', async (importOriginal) => {
  const real = await importOriginal<typeof import('react')>();
  return { ...real, useState(initial: unknown) {
    return real.useState(initial === null && loaded.length ? loaded.shift() : initial);
  } };
});
const confirm = vi.hoisted(() => vi.fn<(props: ComponentProps<typeof PlanConfirmDialog>) => null>(() => null));
const click = vi.hoisted(() => new Map<string, () => void>());
vi.mock('../../components/PlanConfirmDialog', () => ({ PlanConfirmDialog: confirm }));
vi.mock('../../components/JobTriggerDialog', () => ({ JobTriggerDialog: () => null }));
vi.mock('../../components/InfoHint', () => ({ InfoHint: () => null, InfoCard: () => null }));
vi.mock('../../context/CatalogProvider', () => ({ useCatalog: () => ({ bumpRefresh: vi.fn() }) }));
vi.mock('react-router', () => ({ Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a> }));
vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: 'div', AlertTitle: 'h4', AlertDescription: 'div', Badge: 'span', Spinner: 'span', Input: 'input',
  Card: 'article', CardContent: 'section', CardHeader: 'header', CardTitle: 'h2', CardDescription: 'p', cn: () => '',
  Button: ({ children, onClick, disabled }: { children: ReactNode; onClick?: () => void; disabled?: boolean }) => {
    const label = [children].flat().filter((v) => typeof v === 'string').join('').trim();
    if (onClick && !disabled) click.set(label, onClick);
    return <button disabled={disabled}>{children}</button>;
  },
}));

const post = vi.fn<typeof fetch>();
const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
const app: GrantsPlan = {
  sp_client_id: 'app-reader', control: { catalog: 'control', schema: 'migration' }, authority_summary: null,
  tier1: (['yes', 'no', 'unknown'] as const).map((present) => ({
    privilege: 'SELECT', securableType: 'TABLE', securableFqn: `control.migration.${present}`,
    stmt: `GRANT SELECT ON TABLE control.migration.${present} TO \`app-reader\``, present,
  })),
};
const appPlan: AppGrantsPlan = { plan: app, busy: false, error: null, refresh: vi.fn() };
const change: ViewLine = { ...fixture.sql.line, status: 'missing', grantor: null };
const installer = 'installer@example.invalid';

function handback(name: string) {
  const { plan, plan_id } = fixture.handback.find((c) => c.name === name)!;
  return { ...plan, plan_id };
}

const base: PermissionsView = {
  state: 'ready', reason: null, plan_id: 'abcdefabcdef', convert_rights: 'all_at_once', wave: null,
  who: { user: installer, jobs_identity: { kind: 'service_principal', name: change.grantee }, job_count: 3,
    metastore_admin: false, installer_group: null, deployment: null, install_notebook: '/install' },
  rights: { installer, checks: [], can_install: true, caveat: null, suggested_scopes: '',
    coverage: { schemas: 0, tables: 0, grantable_schemas: 0, grantable_tables: 0, band: 'none',
      candidates: [], uncovered: [], headline: '' } },
  scopes: ['sales.orders'], stored_scopes: ['sales.orders'], scopes_from: 'stored', scope_note: null,
  lines: [change], summary: { missing: 1 }, counts: {}, missing: 1, pending: 1, unchecked: 0, need_someone_else: 0,
  handback: handback('unknown_prior'), estate_error: null, record_errors: [],
  cli_command: 'install-command', check_command: 'dry-run-check',
};
function render(view: PermissionsView | null = base, error: string | null = null, busy = false) {
  loaded.push(view, error, busy ? null : '0|/api/permissions');
  return renderToStaticMarkup(<PermissionsPanel appPlan={appPlan} />).replace(/&#x27;/g, "'");
}

beforeEach(() => {
  vi.stubGlobal('fetch', post);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
});
afterEach(() => {
  loaded.length = 0;
  click.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('names the installer, deployed jobs and scope defaults without treating grants as the pilot', () => {
  const html = render();
  expect(html).toMatch(/Signed-in installer:.*installer@example.invalid/);
  expect(html).toContain(`service principal ${change.grantee}`);
  expect(html).toContain('The app identity never grants or revokes');
  expect(html).toContain('sales.orders');
  expect(html).toMatch(/blank.*stored scopes.*all grantable/i);
  expect(html).toMatch(/assessment filters.*pilot group.*conversion target/i);
  expect(html).toContain('href="/waves"');
  expect(html).toContain('Switch to per wave');
  expect(post).not.toHaveBeenCalled();
});

it('previews and copies exactly the supplied request, keeping unchecked lines separate', () => {
  const unchecked = { ...change, status: 'unknown' as const, statement: 'GRANT SELECT ON SCHEMA `c`.`s` TO `reader`',
    grantor: 'another owner' };
  const view = { ...base, lines: [{ ...change, grantor: '`sales owners`' }, unchecked] };
  const html = render(view);
  expect(html).toContain('1 missing · 1 not checked');
  expect(html).toContain(requestText(view));
  expect(html).toMatch(/unverified.*not evidence of missing access/i);
  expect(html).toContain('SHOW GRANTS');
  expect(confirm.mock.calls[0][0].statements).toEqual([]);
  click.get('Copy request')!();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(requestText(view));
  expect(post).not.toHaveBeenCalled();
});

it('keeps unknown-only access out of requests and marks a refreshing preview busy', () => {
  const html = render({ ...base, lines: [{ ...change, status: 'unknown' }] }, null, true);
  expect(html).toContain('dry-run-check');
  expect(html).not.toContain('Copy request');
  expect(html).toContain('previous plan');
  expect(confirm.mock.calls[0][0].disabled).toBe(true);
  expect(confirm.mock.calls[0][0].statements).toEqual([`${change.statement};`]);
  expect(post).not.toHaveBeenCalled();
});

it('does not claim access or hand-back readiness from an empty response', () => {
  const html = render({ ...base, lines: [], who: { ...base.who, user: null, jobs_identity: null } });
  expect(html).toMatch(/Signed-in installer:.*not resolved/);
  expect(html).not.toContain('nothing missing');
  expect(html).toContain('No revocations listed');
  expect(confirm).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it('preserves the supplied identity drift refusal and both remedies without suggesting a second grant', () => {
  const moved = fixture.drift.find((c) => c.name === 'moved_to_person')!;
  const html = render({ ...base, rights: moved.report, who: { ...base.who, jobs_identity: moved.current } });
  expect(html).toContain('NO-GO');
  expect(html).toContain(moved.drift);
  expect(html).toMatch(/install.*blocked.*do not grant.*second identity/i);
  expect(html).toContain('Do not request or confirm grants');
  expect(html).not.toContain('Grant the ones you can');
  expect(post).not.toHaveBeenCalled();
});

it('keeps first install and missing SQL access outside the grant and hand-back dialogs', () => {
  const first = render({ ...base, state: 'not_installed' });
  expect(first).toContain('The app cannot perform the first install');
  expect(first).toContain('The CLI command can apply grants');
  expect(first.indexOf('/install')).toBeLessThan(first.indexOf('install-command'));
  const denied = render({ ...base, state: 'cannot_act', reason: 'No SQL access', lines: [{ ...change, status: 'unknown' }] });
  expect(denied).toContain('No SQL access');
  expect(denied).toContain('not checked');
  expect(denied).not.toContain('Copy request');
  expect(confirm).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it('marks a previous plan and incomplete install records as unverified, not missing grants', () => {
  const html = render({ ...base, record_errors: ['Incomplete manifest'], estate_error: 'Catalog read failed' }, 'Warehouse unavailable');
  expect(html).toContain('Warehouse unavailable');
  expect(html).toMatch(/previous.*plan/i);
  expect(html).toContain('Incomplete manifest');
  expect(html).toContain('Catalog read failed');
  expect(html).toMatch(/hand-back.*not verified/i);
  expect(post).not.toHaveBeenCalled();
});

it('shows waiting scopes alongside a separate hand-back review and posts only the matching ID on each confirmation', async () => {
  const review = handback('ready_only');
  const html = render({ ...base, handback: review });
  expect(html).toMatch(/Installer hand-back.*cleanup does not revoke/i);
  expect(html).toMatch(/Waiting.*hr.pay.*sales.orders/i);
  const proposed = html.slice(html.indexOf('For review'));
  expect(proposed).toContain('CATALOG finance');
  expect(proposed).toContain(review.revokes[0].grantee);
  expect(html).toMatch(/permission picker does not narrow/i);
  expect(html).toContain(review.plan_id);
  expect(html).not.toContain('ready to hand back');
  const dialogs = confirm.mock.calls.map(([props]) => props);
  const grant = dialogs.find((d) => d.copy === DIALOG_COPY.grantPermissions)!;
  const revoke = dialogs.find((d) => d.copy === DIALOG_COPY.handBackRights)!;
  expect(grant).toMatchObject({ asUser: installer, planId: base.plan_id, statements: [`${change.statement};`], disabled: false });
  expect(revoke).toMatchObject({ asUser: installer, planId: review.plan_id, statements: [`${review.revokes[0].statement};`] });
  expect(post).not.toHaveBeenCalled();
  post.mockResolvedValueOnce(Response.json({ results: [], summary: { unknown: 1 }, stopped: null }));
  await grant.onConfirm();
  post.mockResolvedValueOnce(Response.json({ error: 'The hand-back plan changed.' }, { status: 409 }));
  expect(await revoke.onConfirm()).toBe('The hand-back plan changed.');
  expect(post.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toStrictEqual([
    ['/api/permissions/grant', 'POST', JSON.stringify({ plan_id: base.plan_id })],
    ['/api/permissions/hand-back', 'POST', JSON.stringify({ plan_id: review.plan_id })],
  ]);
});

it.each(['empty_ready', 'held_sibling', 'missing_member', 'invalid_count', 'missing_ledger_schema', 'ambiguous_history'])(
  'retains the exact refusal and offers no hand-back for %s', (name) => {
    const review = handback(name);
    const html = render({ ...base, handback: review });
    expect(html).toContain('Refused');
    expect(html).toContain(review.refused[0].reason);
    for (const scope of review.waiting ?? []) expect(html).toContain(scope);
    expect(confirm.mock.calls.map(([d]) => d.copy)).not.toContain(DIALOG_COPY.handBackRights);
    expect(post).not.toHaveBeenCalled();
  },
);

it('separates the app identity and copies all supplied statements without granting or refreshing', () => {
  const html = renderToStaticMarkup(<GrantsPanel state={appPlan} />);
  expect(html).toContain('app-reader');
  expect(html).toMatch(/SHOW GRANTS.*not checked.*unverified/i);
  expect(html).toContain('Present');
  expect(html).toContain('Missing');
  expect(html).toContain('Copy all SQL');
  click.get('Copy all SQL')!();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(app.tier1.map((g) => `${g.stmt};`).join('\n'));
  expect(appPlan.refresh).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it('does not direct the installer to run as the app or treat stale app checks as current', () => {
  const html = renderToStaticMarkup(<GrantsPanel state={{
    ...appPlan, plan: { ...app, sp_client_id: null, tier1: [] }, error: 'Warehouse unavailable',
  }} />);
  expect(html).toContain('Warehouse unavailable');
  expect(html).toContain('previous check');
  expect(html).toContain('Service principal id not resolved');
  expect(html).not.toContain('SELECT current_user()');
  expect(post).not.toHaveBeenCalled();
});

it('keeps the panel-specific copy within the existing plain-language limits', () => {
  const copy = INSTALLER_COPY;
  for (const [kind, entries] of [
    ['title', [copy.noChecks, copy.request, copy.handback.title, copy.copySql]],
    ['subtitle', [copy.firstInstall, copy.planReview, copy.planBlocked, copy.handback.subtitle]],
  ] as const) {
    for (const text of entries) expect([...copyViolations(text), ...lengthViolations(text, kind)], text).toEqual([]);
  }
});
