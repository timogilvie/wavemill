"""Analyze only the immutable bytes listed in manifest.json; no fitting/scoring."""
import collections
import json
import pathlib
import sqlite3
from inventory import OUT, objects, digest


def load(path):
    try:
        return list(objects(path.read_text()))
    except (ValueError, OSError) as error:
        return [{'parseError': str(error)}]


def main():
    manifest = json.loads((OUT / 'manifest.json').read_text())
    snap = pathlib.Path(manifest['snapshotRoot'])
    for source in manifest['sources']:
        assert digest((snap / source['snapshot']).read_bytes()) == source['sha256'], source['snapshot']
    summaries = []
    traces = []
    for repo in manifest['repositories']:
        base = snap / repo['snapshot']
        if not repo['evalExists']:
            continue
        rows = load(base / 'evals.jsonl')
        priced = [r for r in rows if isinstance(r.get('workflowCost'), (int, float))]
        events = collections.Counter()
        retry_events = []
        for p in base.glob('artifacts/*/trace.jsonl'):
            rs = load(p)
            for r in rs:
                events[r.get('event', 'missing_event')] += 1
                # Discovery filter only, never used as a stall label or retry count.
                if any(word in str(r.get('event', '')).lower() for word in ['retry', 'relaunch', 'recovery']):
                    retry_events.append({'source': str(p), 'event': r})
            traces.append({'repo': repo['snapshot'], 'task': p.parent.name,
                           'source': str(p), 'records': rs})
        result = {
            'repo': repo['snapshot'], 'rows': len(rows), 'pricedRows': len(priced),
            'positiveCostRows': sum(r['workflowCost'] > 0 for r in priced),
            'pricedRowsBeforeInitiativeCreation': sum(r.get('timestamp', '') < '2026-11-10T14:06:47.263Z' for r in priced),
            'distinctEvalIds': len({r.get('id') for r in rows}),
            'fieldCoverage': {key: sum(bool(r.get(key)) for r in rows) for key in [
                'executionEconomics', 'taskCostSummary', 'stageExecution', 'interventions', 'budgetExhaustions']},
            'traceEvents': dict(events), 'retryDiscoveryEvents': len(retry_events),
            'artifactCoverage': repo['artifactFiles'],
        }
        retry_rows = []
        for stream in (base / 'session-events').glob('*.jsonl'):
            for row in load(stream):
                if row.get('type') == 'retry':
                    retry_rows.append(row)
        result['nativeRetryEvents'] = len(retry_rows)
        result['nativeRetrySessionIds'] = len({r.get('sessionId') for r in retry_rows})
        result['nativeRetryReasonLabels'] = dict(collections.Counter(r.get('reason', '').split(':')[0] for r in retry_rows))
        ledger = base / 'ledger.sqlite'
        if ledger.exists():
            con = sqlite3.connect(ledger.resolve().as_uri() + '?mode=ro&immutable=1', uri=True)
            result['ledger'] = {
                'tasksByKind': con.execute('select kind,count(*),sum(attempt) from task group by kind').fetchall(),
                'evidenceEvents': con.execute('select source,event,count(*) from evidence group by source,event').fetchall(),
            }
            con.close()
        summaries.append(result)
        (base / 'retry-discovery.json').write_text(json.dumps(retry_events, indent=2) + '\n')
    report = {'protocolSha256': manifest['protocolSha256'], 'sourceHashesVerified': len(manifest['sources']),
              'repositories': summaries,
              'totals': {key: sum(r[key] for r in summaries) for key in ['rows', 'pricedRows', 'positiveCostRows', 'retryDiscoveryEvents']}}
    (OUT / 'inventory-results.json').write_text(json.dumps(report, indent=2) + '\n')
    # Raw trace payloads stay alongside other private snapshot data.
    (snap / 'trace-records.json').write_text(json.dumps(traces) + '\n')
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
