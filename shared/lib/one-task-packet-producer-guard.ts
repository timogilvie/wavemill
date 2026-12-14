import type { GuardSpec } from '../../tools/lib/source-guard.ts';

/** Planning prompts must leave packet production and post-expansion routing to the controller. */
export const ONE_TASK_PACKET_PRODUCER_GUARD: GuardSpec = {
  name: 'one-task-packet-producer',
  findingNoun: 'planner task-packet producer instruction(s)',
  suppressionMarker: 'allow-one-task-packet-producer',
  allowlistFile: 'tools/one-task-packet-producer-allowlist.txt',
  invariantPaths: [
    'shared/lib/one-task-packet-producer-guard.ts',
    'tools/check-one-task-packet-producer.ts', // install-paths: allow guard CLI path is its invariant identity
  ],
  invariantDocs: ['docs/invariants/one-task-packet-producer.md'],
  remediation: ['Planning prompts must read controller-prepared inputs and leave packet production and rerouting to the controller.'],
  tsExtensions: ['.md'],
  shellExtensions: [],
  patterns: [
    {
      name: 'expand-issue-ts-in-prompt',
      description: 'agent instruction to run expand-issue.ts and produce a planning packet',
      lang: 'ts',
      re: /expand-issue\.ts/,
      scopedPaths: ['tools/prompts/'],
    },
    {
      name: 'route-task-post-expansion-in-prompt',
      description: 'agent instruction to write the controller-owned post-expansion route artifact',
      lang: 'ts',
      re: /(?=.*route-task\.ts)(?=.*\.post-expansion-route\.json)/,
      scopedPaths: ['tools/prompts/'],
    },
  ],
};
