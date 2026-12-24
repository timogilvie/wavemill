#!/usr/bin/env -S npx tsx
import { resolve } from 'node:path';
import { runGuardCli, type GuardSpec } from './lib/source-guard.ts';

const spec: GuardSpec = {
  name: 'journey-review-writer',
  findingNoun: 'private journey review writer(s)',
  suppressionMarker: 'allow-journey-review-writer',
  allowlistFile: 'tools/journey-review-writer-allowlist.txt',
  invariantPaths: ['tools/check-journey-review-writer.ts'], // install-paths: allow tracked guard scope
  invariantDocs: ['docs/invariants/golden-journeys.md'],
  excludedPrefixes: [],
  shellExtensions: ['', '.sh', '.bash'],
  patterns: [{
    name: 'private-review-iteration-write',
    description: 'use the shared fake tool writer or invoke the real review CLI',
    lang: 'both',
    re: /\breviewIterations["']?\s*[:=](?!=)|\bappendToolReviewIteration(?:ToFeatureDir)?\s*\(/,
    scopedPaths: ['tests/journeys/', 'tests/fakes/bin/'],
  }],
  remediation: ['Write the tool verdict with tests/fakes/review-tool.ts, then write agent metadata separately.'],
};
runGuardCli(spec, resolve(process.argv[2] ?? import.meta.dirname + '/..'));
