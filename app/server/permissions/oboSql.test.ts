import { afterEach, describe, expect, it } from 'vitest';
import { grantPermissions, permissionsView } from '../routes/permissions.js';
import { SP, deps, world } from '../routes/permissions.testutil.js';
import { fakeWorkspace, outcome } from '../sdk/fakeWorkspace.testutil.js';
import { setWorkspaceForTest, toStatementOutcome } from '../sdk/workspace.js';
import { oboSql } from './oboSql.js';

afterEach(() => setWorkspaceForTest(null));

const env = { DATABRICKS_HOST: 'https://example.invalid', DATABRICKS_WAREHOUSE_ID: 'offline' };
const show = 'SHOW GRANTS ON SCHEMA `sales`.`orders`';
const firstChunk = toStatementOutcome({
  status: { state: 'SUCCEEDED' },
  manifest: {
    truncated: false, totalRowCount: 2n, totalChunkCount: 2,
    schema: { columns: [{ name: 'Principal' }, { name: 'ActionType' }] },
  },
  result: { dataArray: [['someone-else', 'SELECT']], nextChunkIndex: 1 },
});

describe('OBO installer evidence', () => {
  it.each([true, undefined])('rejects missing or partial completeness (%s) even with rows', async (truncated) => {
    const user = fakeWorkspace({ executeStatement: () => Promise.resolve({ ...firstChunk, truncated }) });
    setWorkspaceForTest({ user: () => user });
    await expect(oboSql('offline', env)(show)).rejects.toThrow(/incomplete|truncated/i);
  });

  it('does not feed a partial stored scope into grant planning', async () => {
    const w = world({ scopes: [{ scope: 'sales.orders', scope_rows: 2 }] });
    await expect(permissionsView(deps(w), {})).rejects.toThrow(/incomplete/i);
  });

  it('rejects ambiguous privilege columns before mapping rows', async () => {
    const user = fakeWorkspace({ executeStatement: () =>
      Promise.resolve(outcome({ columns: ['Principal', 'Principal'], rows: [[SP, 'other']], truncated: false })) });
    setWorkspaceForTest({ user: () => user });
    await expect(oboSql('offline', env)(show)).rejects.toThrow(/incomplete/i);
  });

  it.each([show, '.migration_scope', '.audit_log', '.ownership_ledger', '.table_manifest', 'information_schema.tables'])(
    'never previews or applies an incomplete %s read, even with an earlier plan id', async (partial) => {
      const w = world();
      w.grants.set('SCHEMA sales.orders', [{ Principal: SP, ActionType: 'MANAGE' }]);
      const d = deps(w);
      const opts = { scopes: 'sales.orders' };
      const { plan_id } = await permissionsView(d, opts);
      const run = d.sql;
      expect(firstChunk.truncated).toBe(true);
      const user = fakeWorkspace({ executeStatement: () => Promise.resolve(firstChunk) });
      setWorkspaceForTest({ user: () => user });
      const obo = oboSql('offline', env);
      d.sql = (s) => s.includes(partial) && /^(SELECT|SHOW)/.test(s) ? obo(s) : run(s);
      await expect(permissionsView(d, opts)).rejects.toThrow(/incomplete|truncated/i);
      await expect(grantPermissions(d, { ...opts, plan_id })).rejects.toThrow(/incomplete|truncated/i);
      expect(w.log.filter((s) => /^(INSERT|UPDATE|MERGE|GRANT|REVOKE)/.test(s))).toEqual([]);
    },
  );

  it('accepts proven empty results and write acknowledgements without a result set', async () => {
    const user = fakeWorkspace({ executeStatement: ({ statement }) =>
      Promise.resolve(outcome({ truncated: statement !== show })) });
    setWorkspaceForTest({ user: () => user });
    const sql = oboSql('offline', env);
    await expect(sql(show)).resolves.toEqual([]);
    await expect(sql('UPDATE ctl.migration.ownership_ledger SET status = NULL WHERE false')).resolves.toEqual([]);
  });
});
