import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { Stepper, type StepperStep } from './Stepper';

vi.mock('@databricks/appkit-ui/react', () => ({ cn: (...styles: string[]) => styles.join(' ') }));

const steps: StepperStep[] = [
  { id: 'one', label: 'Check', status: 'done' },
  { id: 'two', label: 'Verify', status: 'active' },
  { id: 'three', label: 'Finish', status: 'blocked', sublabel: 'schema'.repeat(30) },
];

it.each(['phases', 'pipeline', 'bracket'] as const)('labels %s statuses without relying on colour or hover', (variant) => {
  const html = renderToStaticMarkup(<Stepper variant={variant} steps={steps} label="Migration steps" />);
  expect(html).toContain('aria-label="Migration steps"');
  expect(html.match(/aria-current="step"/g)).toHaveLength(1);
  expect(html).toMatch(/done.*Verify.*blocked/i);
  expect(html).not.toContain('truncate');
});

it('keeps the dark group tracker legible without asserting completion of earlier steps', () => {
  const html = renderToStaticMarkup(<Stepper variant="group" steps={steps} label="Stages" />);
  expect(html).toContain('text-[var(--fg-on-dark-2)]');
  expect(html.match(/aria-current="step"/g)).toHaveLength(1);
  expect(html).not.toMatch(/done|completed/i);
});
