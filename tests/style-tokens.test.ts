import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { styleInventory } from '../scripts/style-inventory';

it('keeps the shared design system migration one-way for CSS, inline styles and icons', () => {
  const existing = readFileSync('tests/style-exceptions.txt', 'utf8').trimEnd();
  expect(styleInventory().join('\n'), 'Use a shared role for additions. Delete retired exceptions.').toBe(existing);
});
