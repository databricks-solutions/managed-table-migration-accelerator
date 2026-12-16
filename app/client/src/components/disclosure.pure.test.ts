import { expect, it } from 'vitest';
import { shouldMount } from './disclosure.pure';

it('defers only secondary content and never unmounts it after first open', () => {
  expect(shouldMount(true, false)).toBe(false);
  expect(shouldMount(false, false)).toBe(true);
  expect(shouldMount(true, true)).toBe(true);
  expect(shouldMount(false, true)).toBe(true);
});
