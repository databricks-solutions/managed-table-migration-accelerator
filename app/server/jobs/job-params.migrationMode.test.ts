import { describe, expect, it } from 'vitest';
import { migrationJobs } from './job-params.js';
import { MCP_CONVERT_SCHEMA } from '../mcp/job-tools.js';

const jobs = migrationJobs.jobs!;
const CASES = [
  { alias: 'convert', schema: jobs.convert.params!, scope: { target_schema: 'cat.sales' } },
  { alias: 'dry_run', schema: jobs.dry_run.params!, scope: { schema_filter: 'sales' } },
  { alias: 'bulk_convert', schema: jobs.bulk_convert.params!, scope: { plan_run_id: 'p1', batch_id: 'batch_01' } },
];

describe('migration_mode on the convert, dry-run and bulk-convert aliases', () => {
  for (const { alias, schema, scope } of CASES) {
    it(`${alias}: COPY, IN_PLACE or omitted`, () => {
      expect(schema.safeParse({ ...scope }).success).toBe(true);
      expect(schema.safeParse({ ...scope, migration_mode: 'COPY' }).success).toBe(true);
      expect(schema.safeParse({ ...scope, migration_mode: 'IN_PLACE' }).success).toBe(true);
    });
    it(`${alias}: rejects other spellings and the deploy-fixed preview flag`, () => {
      for (const bad of ['in_place', 'IN PLACE', 'MOVE', '']) {
        expect(schema.safeParse({ ...scope, migration_mode: bad }).success, bad).toBe(false);
      }
      expect(schema.safeParse({ ...scope, in_place_enabled: true }).success).toBe(false);
      expect(schema.safeParse({ ...scope, in_place_enabled: 'true' }).success).toBe(false);
    });
  }

  it('the MCP mtm_convert schema carries migration_mode but still no downgrade knob', () => {
    expect(MCP_CONVERT_SCHEMA.safeParse({ target_schema: 'cat.sales', migration_mode: 'IN_PLACE' }).success).toBe(true);
    expect(
      MCP_CONVERT_SCHEMA.safeParse({ target_schema: 'cat.sales', migration_mode: 'IN_PLACE', require_compaction_frozen: false }).success,
    ).toBe(false);
  });
});
