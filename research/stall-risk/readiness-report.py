"""Create the ten-run coverage table and verify the frozen audit sources."""
import hashlib
import json
import pathlib
import sys
from collections import Counter

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from inventory import objects

OUT = HERE / 'readiness'
manifest = json.loads((OUT / 'manifest.json').read_text())
snap = pathlib.Path(manifest['snapshot'])
selection = json.loads((OUT / 'selection.json').read_text())
sessions = json.loads((OUT / 'sessions.json').read_text())
canonical = json.loads((snap / 'canonical-readiness.json').read_text())
evals = [json.loads(line) for line in (snap / 'evals.jsonl').open() if line.strip()]

for source in manifest['sources']:
    assert hashlib.sha256((snap / source['snapshot']).read_bytes()).hexdigest() == source['sha256'], source['source']

rows = []
for run, stream, evidence in zip(selection['runs'], sessions, canonical):
    assert run['issue'] == stream['issue'] == evidence['issue']
    dirs = [snap / d['snapshot'] for d in run['evidenceDirs']]
    ready = []
    ready_publications = []
    for d in dirs:
        p = d / '.ready-result.json'
        if p.exists():
            r = json.loads(p.read_text())
            if r.get('status') == 'completed':
                ready.append({'source': str(p.relative_to(snap)), 'at': r.get('finishedAt'), 'kind': 'result'})
        p = d / 'trace.jsonl'
        if p.exists():
            ready.extend({'source': str(p.relative_to(snap)), 'at': r.get('timestamp'), 'kind': 'trace'}
                for r in objects(p.read_text()) if r.get('phase') == 'ready' and r.get('event') == 'phase_completed')
        p = d / '.head-moves.jsonl'
        if p.exists():
            ready_publications.extend({'source': str(p.relative_to(snap)), 'at': r.get('publishedAt')}
                for r in objects(p.read_text()) if r.get('stage') == 'ready')
    candidates = [r for r in evals if r.get('issueId') == run['issue'] and r.get('timestamp', '') >= run['selectedLaunchAt'][:19]]
    latest = max(candidates, key=lambda r: r['timestamp']) if candidates else None
    outcome = run.get('lifecycle', {}).get('workflowOutcome') or run.get('workflowOutcome') or run.get('status')
    coding = next((s['result'] for s in evidence['stageResults'] if s['stage'] == 'coding'), {})
    row = {**stream, 'recordedOutcome': outcome,
        'humanRecoveryEvents': [t['at'] for t in evidence['touches'] if t['attribution'] == 'human' and t['class'] == 'R'],
        'approvalEvents': sum(t['attribution'] == 'approval' for t in evidence['touches']),
        'readyCompletionEvidence': ready, 'readyPublicationOnlyEvidence': ready_publications,
        'readyResultArchived': any((snap / d['snapshot'] / '.ready-result.json').exists() for d in run['evidenceDirs'] if d['kind'] == 'archive'),
        'ownershipRowsWithRunId': sum(bool(r.get('runId') or r.get('run_id')) for r in evidence['rawLaunches']),
        'stageResultsWithRunId': sum(bool(s['result'].get('runId') or s['result'].get('run_id')) for s in evidence['stageResults']),
        'codingExecutedModel': coding.get('executedModel'),
        'evalId': latest.get('id') if latest else None,
        'workflowCost': latest.get('workflowCost') if latest else None,
        'codingCostByKind': latest.get('workflowCostByKind', {}).get('coding') if latest else None,
        'workflowCostStatus': latest.get('workflowCostStatus') if latest else None,
        'costCoverageReported': latest.get('workflowCostAttribution', {}).get('coverage') if latest else None,
        'labelStatus': 'censored: ongoing' if outcome == 'active' else 'requires independent label review',
    }
    rows.append(row)
summary = {
    'runs': len(rows), 'outcomes': dict(Counter(r['recordedOutcome'] for r in rows)),
    'anyCoding20CallSegment': sum(bool(r['call20At']) for r in rows),
    'initialCoding20CallSegment': sum(bool(r['initialCall20AtBeforeRelaunch']) for r in rows),
    'runsWithProviderTranscriptDiscoveryMismatch': sum(r['providerCodingFilesMissedByCanonicalReader'] > 0 for r in rows),
    'runsWithCanonicalHumanRecovery': sum(bool(r['humanRecoveryEvents']) for r in rows),
    'runsWithExplicitReadyCompletionEvidence': sum(bool(r['readyCompletionEvidence']) for r in rows),
    'runsWithOwnershipRunId': sum(r['ownershipRowsWithRunId'] > 0 for r in rows),
    'runsWithStageResultRunId': sum(r['stageResultsWithRunId'] > 0 for r in rows),
    'numericWorkflowCosts': sum(isinstance(r['workflowCost'], (int, float)) for r in rows),
    'foreignCodingRows': sum(r['foreignCodingRows'] for r in rows),
    'sourceHashesVerified': len(manifest['sources']),
    'fitOrScoringPerformed': False,
}
(OUT / 'results.json').write_text(json.dumps({'summary': summary, 'runs': rows}, indent=2) + '\n')
print(json.dumps(summary, indent=2))
