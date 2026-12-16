import type { Application, Request, Response } from 'express';
import { preflightConvertAlias, resolvePreflightTarget, runPreflight, type PreflightConvertAlias } from '../mcp/preflight.js';
import { getBulkStatus, liveBulkStatusDeps } from '../mcp/bulk-status.js';
import { reviewId } from '../mcp/reviewedScope.pure.js';
import { rollbackImpactArgs } from '../jobs/job-params.js';
import { getRollbackImpact } from '../mcp/rollback-impact.js';

/**
 * GET /api/convert/preflight?target=<catalog.schema|catalog.schema.table|wave:<id>>[&for=bulk_convert]
 * — the UI's read-only window onto the SAME preflight the MCP tool serves (runPreflight), so the app
 * gate and Genie agree by construction. Returns the PreflightOutput verdict (permission/freeze/
 * managed-location/dry-run) with `impacts.authority` from the stored convert_authority verdicts.
 * `target=batch:<id>&for=bulk_convert` reviews the complete batch. The legacy
 * `wave:<id>&for=bulk_convert` is for advisory impacts only. Triggers nothing.
 */
export function registerConvertPreflightRoute(
  app: Application,
  deps: {
    run?: (target: string, alias: PreflightConvertAlias) => Promise<unknown>;
    bulk?: (batchId: string) => Promise<unknown>;
  } = {},
): void {
  const run = deps.run ?? runPreflight;
  const bulk = deps.bulk ?? ((batch_id: string) => getBulkStatus(liveBulkStatusDeps(), { batch_id }, new Set()));
  // Historical selectors cannot use convert's target resolution or the current plan.
  app.get('/api/rollback/impact', async (req: Request, res: Response) => {
    const scope = rollbackImpactArgs.safeParse(req.query);
    if (!scope.success) {
      res.status(400).json({ error: 'Supply one exact table or historical plan_run_id and wave_id.', issues: scope.error.issues });
      return;
    }
    res.json(await getRollbackImpact(scope.data));
  });

  app.get('/api/convert/preflight', (req: Request, res: Response) => {
    void (async () => {
      const target = resolvePreflightTarget({
        target: typeof req.query.target === 'string' ? req.query.target : undefined,
      });
      if (!target) {
        res.status(400).json({ error: 'target is required (catalog.schema or catalog.schema.table)' });
        return;
      }
      const alias = preflightConvertAlias(req.query.for);
      if (!alias) {
        res.status(400).json({ error: 'for must be convert or bulk_convert' });
        return;
      }
      if (/^batch:/i.test(target)) {
        const id = target.slice('batch:'.length);
        if (alias !== 'bulk_convert' || !reviewId(id)) {
          res.status(400).json({ error: 'Use target=batch:<id> with for=bulk_convert.' });
          return;
        }
        res.json(await bulk(id));
        return;
      }
      res.json(await run(target, alias));
    })().catch((err: unknown) => {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    });
  });
}
