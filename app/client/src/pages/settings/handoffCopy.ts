import { SETUP_MESSAGES as message } from '../../lib/sectionCopy';
import type { SetupState, checkSnapshot, setupIssue } from './handoff.pure';

export { handoffCopy } from '../../lib/sectionCopy';

type Issue = NonNullable<ReturnType<typeof setupIssue> | ReturnType<typeof checkSnapshot>>;

export const setupIssues = {
  checking: ['checking', message.checking],
  starting: ['checking', message.starting],
  warehouse: ['unknown', message.warehouse],
  denied: ['gap', message.denied],
  'missing-access': ['gap', message['missing-access']],
  column: ['incompatible', message.column],
  object: ['incompatible', message.object],
  namespace: ['incompatible', message.namespace],
  'mixed-jobs': ['incompatible', message['mixed-jobs']],
  incomplete: ['unknown', message.incomplete],
  unresolved: ['unknown', message.unresolved],
} as const satisfies Record<Issue, readonly [SetupState, string]>;
