import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { fixture } from '../pages/convert/rollback.testutil';

// Documentation parity only. This does not prove that an effect was prevented.
it('records each shared decision, reason and forbidden effect without dropping new cases', () => {
  const cases = fixture<{ id: string; decision: string; reason: string; forbidden_effects: string[] }[]>('hardening_cases');
  const record = readFileSync(new URL('../../../docs/guided-contract-replay.md', import.meta.url), 'utf8');
  const entries = record.split(/^- \*\*(?=[A-Z]\d\d)/m).slice(1);
  expect(entries.map((entry) => entry.split('**')[0]).sort()).toEqual(cases.map(({ id }) => id).sort());
  for (const { id, decision, reason, forbidden_effects } of cases) {
    const entry = entries.find((text) => text.startsWith(`${id}**`))!;
    expect(entry, id).toContain(`\`${decision}\` / \`${reason}\``);
    expect(entry, id).toContain(`Forbidden: ${forbidden_effects.map((effect) => `\`${effect}\``).join(', ')}.`);
  }
});
