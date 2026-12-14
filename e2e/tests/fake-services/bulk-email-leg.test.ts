import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { fileURLToPath } from 'node:url';

const E2E = fileURLToPath(new URL('../..', import.meta.url));
const WORKFLOW = path.join(E2E, '../.github/workflows/e2e-tests.yml');
// Built in parts, so this file doesn't match itself
const SENDS_BULK_EMAIL = new RegExp(['bulkEmailEnabled', 'true'].join(': '));

/** The test files CI's email leg runs, from its `EMAIL_PROVIDER_TEST_FILES` list */
function emailLegFiles(): string[] {
  const workflow = fs.readFileSync(WORKFLOW, 'utf8');
  const block = /^ *EMAIL_PROVIDER_TEST_FILES: >-\n((?: +tests\/\S+\n)+)/m.exec(workflow);
  expect(block, 'e2e-tests.yml lists EMAIL_PROVIDER_TEST_FILES').not.toBeNull();
  return block![1]
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

/** The test files that send bulk email through whichever provider the run chooses */
function bulkEmailTestFiles(): string[] {
  return fs
    .readdirSync(path.join(E2E, 'tests'), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.test.ts'))
    .filter((file) => SENDS_BULK_EMAIL.test(fs.readFileSync(path.join(E2E, 'tests', file), 'utf8')))
    .map((file) => `tests/${file.split(path.sep).join('/')}`)
    .sort();
}

test.describe('CI email leg', () => {
  test('runs every test that sends bulk email, and only those', () => {
    expect(emailLegFiles()).toEqual(bulkEmailTestFiles());
  });
});
