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
  patterns: [],
  structuralChecks: [
    {
      name: 'planner-task-packet-producer-instruction',
      description: 'agent instruction to run packet expansion or write the post-expansion route artifact',
      scopedPaths: ['tools/prompts/', 'commands/', '.claude/', '.codex/', 'agents/', 'skills/'],
      find: (sourceText) => {
        const visible = sourceText.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));
        const matches: { line: number; column: number; detail: string }[] = [];
        visible.split(/\r?\n/).forEach((line, index) => {
          const expand = /expand-issue\.ts/.exec(line);
          const route = /route-task\.ts/.test(line) && /\.post-expansion-route\.json/.test(line);
          if (expand) matches.push({ line: index + 1, column: expand.index + 1, detail: 'expand-issue.ts' });
          if (route) matches.push({ line: index + 1, column: line.indexOf('route-task.ts') + 1, detail: 'route-task.ts and .post-expansion-route.json' });
        });
        return matches;
      },
    },
  ],
};
