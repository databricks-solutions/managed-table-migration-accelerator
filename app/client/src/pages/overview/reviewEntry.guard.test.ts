import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const page = (name: string) => readFileSync(new URL(`../${name}.tsx`, import.meta.url), 'utf8');
const pages = ['overview/OverviewPage', 'convert/ConvertPage', 'waves/WavesPage', 'workstreams/StreamingCockpit'];

it('routes expert recovery to independent reviews and never to generic job parameters', () => {
  const expert = page('convert/ConvertPage');
  for (const card of ['RollbackCard', 'CleanupCard']) {
    expect(expert).toContain(`from './${card}'`);
    expect(expert).toContain(`<${card} />`);
    expect(page(`convert/${card}`)).not.toMatch(/<JobTriggerDialog|<WavePicker/);
  }
});

describe('single-wave review entry points', () => {
  it.each(pages)('%s passes only an exact selection and presentation to the shared review', (name) => {
    const src = page(name);
    const dialogs = [...src.matchAll(/<ConvertGateDialog\b([\s\S]*?)\/>/g)];
    expect(dialogs.length).toBeGreaterThan(0);
    for (const [, props] of dialogs) {
      for (const prop of ['planRunId', 'waveId', 'bucket']) expect(props).toContain(`${prop}=`);
      expect(props).not.toMatch(/\.\.\.|[pP]arams|confirm|include_streaming|preflightTarget|coverage|impact|readiness/);
    }
    expect(src.includes('guidedConvertScope(')).toBe(true);
    expect(/alias="convert"|confirm_compaction_paused:\s*true|confirm_vacuum_window|wave_ids:|allow_unreviewed|convertAnyway|require_compaction_frozen/.test(src)).toBe(false);
  });

  it('does not expose an alternative command or a failed-selector fallback in the guided flow', () => {
    const src = page('overview/OverviewPage');
    expect(/<RunItYourself|onlyTables=\{members.error|target_schema: label|isConvertStep\(/.test(src)).toBe(false);
    expect(src).toContain("scope.grain !== 'wave'");
    expect(src).toContain('confirm_execute: false');
  });

  it('never validates the entire estate from a wave, or omits streaming validation/restoration', () => {
    for (const name of [pages[0], pages[2], pages[3]]) {
      const src = page(name);
      const triggers = src.split('<JobTriggerDialog').slice(1).map((s) => s.split('/>')[0]);
      const validate = triggers.filter((s) => s.includes('alias="validate"'));
      expect(validate.length, name).toBeGreaterThan(0);
      for (const trigger of validate) expect(trigger).toMatch(/params=\{\w+\.params\}/);
    }
    expect(page(pages[3])).toContain('alias="unfreeze_verify"');
  });
});
