import { collectWeights, type TimingDoc } from './ci-test-timings.ts';
import type { WeightsManifest } from './shard-balance.ts';

/** Seed only missing journeys from successful artifacts. The regular collector
 * replaces these provisional weights once it has three measurements. */
export function bootstrapJourneyWeights(
  manifest: WeightsManifest,
  docs: TimingDoc[],
  discoveredJourneys: string[],
): WeightsManifest {
  const existing = manifest.suites.journeys ?? {};
  const missing = new Set(discoveredJourneys.filter((id) => !Object.hasOwn(existing, id)));
  const seen = new Set<string>();
  const usable = docs
    .filter((doc) => doc.suite === 'journeys' && typeof doc.runId === 'string' && /^[1-9]\d*$/.test(doc.runId)
      && Number.isFinite(Date.parse(doc.generatedAt)) && doc.tests.every((entry) => entry.result === 'pass'))
    .sort((a, b) => a.generatedAt.localeCompare(b.generatedAt) || a.runId.localeCompare(b.runId))
    .map((doc) => ({
      ...doc,
      tests: doc.tests.filter(({ id }) => {
        const key = `${doc.runId}/${id}`;
        if (!missing.has(id) || seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    }))
    .filter((doc) => doc.tests.length > 0);
  if (usable.length === 0) return manifest;

  const measured = collectWeights(usable, { defaultMs: manifest.defaultMs, allowFewer: true });
  const journeys = Object.fromEntries(Object.entries({ ...existing, ...measured.suites.journeys })
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  const sourceKeys = new Set(manifest.sources.map(({ runId, createdAt }) => `${runId}/${createdAt}`));
  const addedSources = measured.sources.filter(({ runId, createdAt }) => !sourceKeys.has(`${runId}/${createdAt}`));
  return { ...manifest, sources: [...manifest.sources, ...addedSources], suites: { ...manifest.suites, journeys } };
}
