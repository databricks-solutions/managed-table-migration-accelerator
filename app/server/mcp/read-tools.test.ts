import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { READ_TOOLS } from './read-tools.js';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('READ_TOOLS', () => {
  it('names are unique and mtm_-prefixed', () => {
    const names = READ_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n.startsWith('mtm_')).toBe(true);
  });
  it('every backing query file exists on disk', () => {
    for (const t of READ_TOOLS) {
      const p = resolve(APP, `config/queries/${t.query}.sql`);
      expect(() => readFileSync(p, 'utf8')).not.toThrow();
    }
  });
  it('wave-scoped tools declare a wave_id arg', () => {
    const members = READ_TOOLS.find((t) => t.name === 'mtm_get_wave_members');
    expect(members?.args?.safeParse({ wave_id: 'w1' }).success).toBe(true);
    expect(members?.args?.safeParse({}).success).toBe(false);
  });
  it.each(['mtm_list_schema_steps', 'mtm_list_waves', 'mtm_get_wave_members', 'mtm_get_readiness', 'mtm_get_streaming_waves'])(
    '%s routes conversion review to preflight, not the advisory snapshot', (name) => {
      expect(READ_TOOLS.find((t) => t.name === name)?.description).toContain('mtm_conversion_preflight');
    },
  );
});
