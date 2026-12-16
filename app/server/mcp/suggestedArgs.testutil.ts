import { expect } from 'vitest';
import { mcpParamsSchema, TOOL_NAME } from './job-tools.js';
import { PREFLIGHT_ARGS, PREFLIGHT_TOOL_NAME } from './preflight.js';
import { BULK_STATUS_ARGS, BULK_STATUS_TOOL_NAME } from './bulk-status.js';

/** Validate review reads as-is; never manufacture a missing plan, selector or digest. */
export function expectSuggestedArgs(tool: string, args: Record<string, unknown>): void {
  if (tool === PREFLIGHT_TOOL_NAME || tool === BULK_STATUS_TOOL_NAME) {
    (tool === PREFLIGHT_TOOL_NAME ? PREFLIGHT_ARGS : BULK_STATUS_ARGS).parse(args);
    return;
  }
  const alias = Object.keys(TOOL_NAME).find((key) => TOOL_NAME[key] === tool);
  if (!alias) throw new Error(`No alias maps to ${tool}`);
  const schema = mcpParamsSchema(alias);
  if (!schema) throw new Error(`No params schema for ${alias}`);
  const { confirm, ...params } = args;
  if (alias === 'convert' || alias === 'bulk_convert') {
    // Pure builders may include template approvals; the public wave tool strips them.
    if (confirm !== undefined) expect(confirm).toBe(true);
    expect(params).not.toHaveProperty('confirm_vacuum_window');
    expect(schema.safeParse(params).success).toBe(false);
    schema.parse({ confirm_compaction_paused: true, ...params, confirm_vacuum_window: true });
  } else {
    schema.parse(params);
  }
}
