"""Build a conservative task-level feasibility cohort and deterministic audit queue.

These are evidence candidates, not gold labels. Repeated native starts are
attempts within a task, never automatically counted as independent episodes.
"""
import collections
import csv
import hashlib
import json
import pathlib
from datetime import datetime, timezone
from inventory import OUT, objects, digest


def timestamp(value):
    if isinstance(value, (int, float)):
        return value if value > 10**12 else value * 1000
    try:
        return datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp() * 1000
    except (ValueError, TypeError, AttributeError):
        return None


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat() if ms is not None else None


def main():
    manifest = json.loads((OUT / 'manifest.json').read_text())
    snap = pathlib.Path(manifest['snapshotRoot'])
    canonical = json.loads((OUT / 'canonical-audit.json').read_text())
    identities = {s['snapshot']: s['identity'] for s in json.loads((OUT / 'session-identities.json').read_text())}
    tasks = {}

    def task(repo, name):
        return tasks.setdefault((repo, name), {'repo': repo, 'task': name, 'launches': [],
            'readyCompletions': [], 'terminal': [], 'candidateTouches': [], 'streams': [], 'evalIds': [],
            'pricedEvalIds': [], 'explicitRecoveryFiles': [], 'ownershipRows': 0, 'reliability': []})

    for repo in canonical:
        rn = pathlib.Path(repo['repo']).name
        for row in repo.get('reliability', []):
            identity = row.get('identity')
            if identity:
                v = task(rn, identity['taskId'])
                v['linearId'], v['role'] = identity['linearId'], identity['role']
                v['reliability'].append(row)
        for t in repo['tasks']:
            if not t['identity']:
                continue
            v = task(rn, t['name'])
            v['linearId'] = t['identity']['linearId']
            v['role'] = t['identity']['role']
            v['ownershipRows'] = len((t.get('ownership') or {}).get('rows', []))
            for row in (t.get('ownership') or {}).get('rows', []):
                if row.get('stage') == 'coding' or row.get('kind') == 'coding':
                    at = timestamp(row.get('launchedAt'))
                    if at is not None:
                        v['launches'].append(at)
        # Canonical evals may use primary issue IDs for challenger rows. Leave
        # side/pair assignment unresolved rather than silently pooling both arms.
        for t in repo['candidateTouches']:
            task(rn, t.get('issueId'))['candidateTouches'].append(t)
        for r in repo['dedupKeys']:
            v = task(rn, r.get('issueId'))
            v['evalIds'].append(r.get('id'))
            if isinstance(r.get('workflowCost'), (int, float)):
                v['pricedEvalIds'].append(r['id'])

    traces = json.loads((snap / 'trace-records.json').read_text())
    for trace in traces:
        v = task(trace['repo'], trace['task'])
        for row in trace['records']:
            at = timestamp(row.get('timestamp'))
            if at is None:
                continue
            ev, phase = row.get('event'), row.get('phase')
            if ev == 'phase_started' and phase == 'coding':
                v['launches'].append(at)
            if ev == 'phase_completed' and phase == 'ready' and row.get('status') == 'ok':
                v['readyCompletions'].append(at)

    for source in manifest['sources']:
        rel = source['snapshot']
        parts = pathlib.Path(rel).parts
        if len(parts) >= 4 and parts[1] == 'artifacts':
            v = task(parts[0], parts[2])
            if parts[-1] == 'terminal-record.json':
                r = json.loads((snap / rel).read_text())
                v['terminal'].append({'reason': r.get('reason'), 'releasedAt': r.get('releasedAt'), 'source': rel})
            if parts[-1] == '.operator-intervention.json':
                v['explicitRecoveryFiles'].append(rel)
            if parts[-1] == '.coding-result.json':
                r = json.loads((snap / rel).read_text())
                if timestamp(r.get('startedAt')) is not None:
                    v['launches'].append(timestamp(r['startedAt']))
            if parts[-1] == '.head-moves.jsonl':
                for r in objects((snap / rel).read_text()):
                    if r.get('stage') == 'ready' and timestamp(r.get('publishedAt')) is not None:
                        v['readyCompletions'].append(timestamp(r['publishedAt']))
            if parts[-1] == '.terminal-history.jsonl':
                for r in objects((snap / rel).read_text()):
                    payload = r.get('payload', {})
                    if payload.get('event') == 'ready_complete' and timestamp(payload.get('timestamp')) is not None:
                        v['readyCompletions'].append(timestamp(payload['timestamp']))
            if parts[-1] == '.ready-result.json':
                r = json.loads((snap / rel).read_text())
                if r.get('status') == 'completed' and timestamp(r.get('finishedAt')) is not None:
                    v['readyCompletions'].append(timestamp(r['finishedAt']))

    # External source identity was established from an exact session reference.
    external = collections.defaultdict(set)
    for name, sid, path in json.loads((snap / 'coding-session-paths.json').read_text()):
        external[sid].add(name)
    errors = []
    for source in manifest['sources']:
        rel = source['snapshot']
        parts = pathlib.Path(rel).parts
        is_external = parts[0] == 'external-transcripts'
        is_native = 'native-transcripts' in parts or 'archived-native-transcripts' in parts
        is_stream = 'session-events' in parts
        if not (is_external or is_native or is_stream):
            continue
        if is_external:
            sid = parts[1]
            candidates = external[sid]
            # Refuse ambiguous session→task joins.
            if len(candidates) != 1:
                errors.append({'source': rel, 'reason': 'ambiguous external task', 'candidates': sorted(candidates)})
                continue
            name = next(iter(candidates))
            # All exact captured external references currently belong to this repo;
            # verify candidates against canonical evidence before accepting below.
            matching_repos = [rn for rn, tn in tasks if tn == name]
            if len(matching_repos) != 1:
                errors.append({'source': rel, 'reason': 'ambiguous external repository'})
                continue
            rn = matching_repos[0]
        else:
            identity = identities.get(rel)
            if not identity:
                errors.append({'source': rel, 'reason': 'no canonical task identity'})
                continue
            name, rn = identity['taskId'], parts[0]
            if is_stream and 'coding' not in pathlib.Path(rel).name:
                continue
        v = task(rn, name)
        if not is_external:
            v['linearId'], v['role'] = identity['linearId'], identity['role']
        tools = []
        starts = []
        invalid = 0
        for line in (snap / rel).open():
            try:
                r = json.loads(line)
            except ValueError:
                invalid += 1
                continue
            typ = r.get('type')
            at = timestamp(r.get('timestamp'))
            if typ == 'session_started' and at is not None:
                starts.append(at)
            calls = []
            if typ == 'tool_started' or typ == 'tool_call':
                calls = [r]
            elif typ == 'assistant':
                content = r.get('message', {}).get('content', [])
                if isinstance(content, list):
                    calls = [b for b in content if isinstance(b, dict) and b.get('type') == 'tool_use']
            elif typ == 'response_item' and r.get('payload', {}).get('type') in ['function_call', 'custom_tool_call']:
                calls = [r['payload']]
            if at is not None:
                tools.extend([at] * len(calls))
        tools.sort()
        v['streams'].append({'source': rel, 'sha256': source['sha256'], 'kind': 'external' if is_external else 'native' if is_native else 'canonical-events',
            'toolCalls': len(tools), 'call20At': iso(tools[19]) if len(tools) >= 20 else None,
            'firstToolAt': iso(tools[0]) if tools else None, 'lastToolAt': iso(tools[-1]) if tools else None,
            'sessionStarts': [iso(t) for t in starts], 'invalidLines': invalid})

    cohort = []
    for v in tasks.values():
        if not v['task']:
            continue
        v['launches'] = sorted(set(v['launches']))
        v['readyCompletions'] = sorted(set(v['readyCompletions']))
        start = v['launches'][0] if v['launches'] else None
        ends = [t for t in v['readyCompletions'] if start is not None and t >= start]
        v['firstCodingLaunch'] = iso(start)
        v['firstReadyCompletion'] = iso(ends[0]) if ends else None
        v['hasRecordedCall20'] = any(s['call20At'] for s in v['streams'])
        # Stream existence/call count does NOT prove that call20 belongs to the
        # first autonomous episode. Keep that join explicitly pending audit.
        v['hasLaunchAndReady'] = bool(start is not None and ends)
        if v['explicitRecoveryFiles']:
            stratum = 'explicit-recovery'
        elif any(t['attribution'] == 'approval' for t in v['candidateTouches']):
            stratum = 'planned-approval'
        elif v['hasLaunchAndReady'] and not any(t['attribution'] == 'human' for t in v['candidateTouches']):
            stratum = 'candidate-autonomous-success'
        else:
            stratum = 'unknown-or-ambiguous'
        v['auditStratum'] = stratum
        v['goldLabel'] = None
        v['goldLabelReason'] = 'Independent review and episode boundary/coverage audit pending'
        cohort.append(v)
    cohort.sort(key=lambda v: (v['repo'], v['task']))
    (OUT / 'cohort-evidence.json').write_text(json.dumps(cohort, indent=2) + '\n')
    sample = []
    for stratum in ['explicit-recovery', 'planned-approval', 'candidate-autonomous-success', 'unknown-or-ambiguous']:
        candidates = [v for v in cohort if v['auditStratum'] == stratum]
        candidates.sort(key=lambda v: hashlib.sha256(f"HOK-3474:{v['repo']}:{v['task']}".encode()).hexdigest())
        sample.extend(candidates[:10])
    (OUT / 'label-audit-packet.json').write_text(json.dumps(sample, indent=2) + '\n')
    with (OUT / 'label-review.csv').open('w') as f:
        writer = csv.writer(f)
        writer.writerow(['repo', 'task', 'stratum', 'first_coding_launch', 'first_ready_completion', 'has_call20',
                         'reviewer_label', 'planned_handoff', 'evidence_reference', 'reviewer_notes'])
        for v in sample:
            writer.writerow([v['repo'], v['task'], v['auditStratum'], v['firstCodingLaunch'],
                v['firstReadyCompletion'], v['hasRecordedCall20'], '', '', '', ''])
    summary = {'taskCandidates': len(cohort), 'tasksWithRetainedCodingStreams': sum(bool(v['streams']) for v in cohort),
        'tasksWithCall20Somewhere': sum(v['hasRecordedCall20'] for v in cohort),
        'tasksWithLaunchAndReady': sum(v['hasLaunchAndReady'] for v in cohort),
        'tasksWithCall20AndLaunchAndReady': sum(v['hasRecordedCall20'] and v['hasLaunchAndReady'] for v in cohort),
        'strata': dict(collections.Counter(v['auditStratum'] for v in cohort)),
        'auditSample': len(sample), 'goldLabels': 0, 'joinErrors': errors,
        'verdict': 'Feasibility not established; no fitting or scoring. Candidate tasks are not independent labeled episodes.'}
    (OUT / 'cohort-summary.json').write_text(json.dumps(summary, indent=2) + '\n')
    print(json.dumps({k:v for k,v in summary.items() if k != 'joinErrors'}, indent=2))


if __name__ == '__main__':
    main()
