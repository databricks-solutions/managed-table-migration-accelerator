import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { applyConvertSelectorRules, CONVERT_SELECTOR_FIELDS, triggerParams } from './job-params.js';

const confirmations = { confirm_compaction_paused: true, confirm_vacuum_window: true };
const digest = '0123456789abcdef'.repeat(4);
const wave = { ...confirmations, wave_ids: 'wave_03', expected_plan_run_id: 'p1', expected_scope_digest: digest };
const batch = { ...confirmations, plan_run_id: 'p1', batch_id: 'batch_03', expected_batch_digest: digest };

describe.each([
  { name: 'convert', schema: triggerParams('convert')!, valid: wave, ids: ['wave_ids', 'expected_plan_run_id'], hash: 'expected_scope_digest' },
  { name: 'shared MCP selector', schema: applyConvertSelectorRules(z.object(CONVERT_SELECTOR_FIELDS).strict()), valid: wave, ids: ['wave_ids', 'expected_plan_run_id'], hash: 'expected_scope_digest' },
  { name: 'bulk_convert', schema: triggerParams('bulk_convert')!, valid: batch, ids: ['plan_run_id', 'batch_id'], hash: 'expected_batch_digest' },
])('$name reviewed scope', ({ schema, valid, ids, hash }) => {
  it('accepts exactly the reviewed fields without adding an opt-in or changing an identifier', () => {
    expect(schema.parse(valid)).toEqual(valid);
  });

  it('rejects a missing, non-string, padded or multi-valued identity instead of normalizing it', () => {
    for (const key of ids) {
      for (const value of [undefined, null, 1, ['w1'], '', ' ', ' w1', 'w1 ', 'w1\n', 'w1 w2', 'w1,w2', 'w1,w1', ',w1', 'w1,', 'w1;w2']) {
        expect(schema.safeParse({ ...valid, [key]: value }).success, `${key}: ${JSON.stringify(value)}`).toBe(false);
      }
    }
  });

  it('requires a lowercase SHA-256 hex digest, not an unreviewed or partial request', () => {
    for (const value of [undefined, '', digest.slice(1), `${digest}0`, ` ${digest}`, digest.toUpperCase(), 'g'.repeat(64), 123]) {
      expect(schema.safeParse({ ...valid, [hash]: value }).success).toBe(false);
    }
  });

  it.each(Object.keys(confirmations))('requires an explicit literal true for %s', (key) => {
    for (const value of [undefined, false, 'true', 1, null]) {
      expect(schema.safeParse({ ...valid, [key]: value }).success).toBe(false);
    }
  });

  it('rejects widening, substitutions, CLI-only switches, and unknown fields on an otherwise valid request', () => {
    const extras = {
      ...('wave_ids' in valid ? batch : wave),
      target_schema: 'cat.sales', bucket: 'streaming', include_streaming: true, owning_workspace: '123',
      wave_id: 'wave_03', selected_wave_id: 'wave_03', selected_plan_run_id: 'p1', selected_scope_digest: digest,
      allow_unreviewed: true, require_compaction_frozen: false, require_pre_convert_actions_cleared: false,
      require_streams_stopped: false, require_writers_stopped: false, require_ownership_leased: false,
      require_owning_workspace: false, recent_optimize_minutes: 0, convert_max_tables_per_wave: 1, nope: 1,
    };
    for (const [key, value] of Object.entries(extras)) {
      if (!(key in valid)) expect(schema.safeParse({ ...valid, [key]: value }).success, key).toBe(false);
    }
  });
});
