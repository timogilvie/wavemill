"""Replay captured HOK-3477 evidence; retain uncertainty in every cohort join."""
import collections
import csv
import hashlib
import json
import pathlib
from inventory import objects
from cohort import timestamp, iso

BASE = pathlib.Path(__file__).resolve().parent
OUT = BASE / 'historical-recovery'


def dump(name, value):
    (OUT / name).write_text(json.dumps(value, indent=2) + '\n')


def main():
    m = json.loads((OUT / 'manifest.json').read_text())
    raw = pathlib.Path(m['rawRoot'])
    old = json.loads((BASE / 'extraction-v2/manifest.json').read_text())
    cutoff = timestamp(old['capturedAt'])
    cohort = json.loads((BASE / 'extraction-v2/cohort-evidence.json').read_text())
    sample = json.loads((BASE / 'extraction-v2/label-audit-packet.json').read_text())
    index = json.loads((OUT / 'transcript-index.json').read_text())
    compressed = json.loads((OUT / 'compressed-manifest.json').read_text()) if (OUT / 'compressed-manifest.json').exists() else None
    extra_blobs = {}
    if compressed:
        index += compressed['files']
        extra_blobs = {x['sha256']:pathlib.Path(compressed['rawRoot'])/x['blob'] for x in compressed['files']}
    keys = {(r['repo'], r['task']) for r in cohort}
    by_task = collections.defaultdict(list)
    stages = collections.defaultdict(list)
    ready = collections.defaultdict(list)
    source_keys = {}
    seen = set()
    invalid_sources = []
    trace_events = collections.Counter()
    # Artifact identity is explicit in its archived path or trace/result content.
    # Never mine an arbitrary narrative for an issue number.
    for s in m['sources']:
        path = s.get('previousSnapshot', s['source'])
        parts = pathlib.Path(path).parts
        candidates = set()
        if s.get('previousSnapshot') and len(parts) >= 4 and parts[1] == 'artifacts':
            candidates.add((parts[0], parts[2]))
        elif 'artifacts' in parts:
            n = parts.index('artifacts')
            if n + 1 < len(parts):
                candidates.update(k for k in keys if k[1] == parts[n+1] and k[0] in parts[:n])
        elif '/private/tmp/hok3474-readiness-20261112/runs/' in path:
            task = path.split('/runs/')[1].split('/')[0]
            candidates.add(('wavemill', task))
        candidates &= keys
        name = pathlib.Path(s.get('originalSource', s['source'])).name
        if name not in ['.coding-result.json', '.ready-result.json', 'trace.jsonl',
                        '.operator-intervention.json', 'terminal-record.json', '.challenge-aborted.json']:
            continue
        try:
            values = list(objects((raw/s['blob']).read_text()))
        except (ValueError, OSError) as e:
            invalid_sources.append({'source': s['source'], 'error': str(e)})
            continue
        if len(candidates) != 1:
            # A trace's own identity can identify a live folder absent a terminal archive.
            ids = {r.get('issueId', r.get('issue')) for r in values if isinstance(r, dict)} - {None}
            if len(ids) == 1:
                possible = [k for k in keys if k[1] == next(iter(ids)) and k[0] in parts]
                if len(possible) == 1: candidates = set(possible)
        if len(candidates) != 1: continue
        key = next(iter(candidates))
        source_keys[s['source']] = key
        if (key, s['sha256']) in seen: continue
        seen.add((key, s['sha256']))
        by_task[key].append({'source': s['source'], 'sha256': s['sha256'], 'name': name})
        for r in values:
            if not isinstance(r, dict): continue
            if name == '.coding-result.json':
                stages[key].append({**r, 'evidenceSource': s['source']})
            if name == '.ready-result.json' and r.get('status') == 'completed':
                t = timestamp(r.get('finishedAt'))
                if t is not None and t <= cutoff:
                    ready[key].append({'at': iso(t), 'source': s['source'], 'kind': 'ready-result'})
            if name == 'trace.jsonl':
                trace_events[r.get('event')] += 1
                if r.get('event') == 'phase_completed' and r.get('phase') == 'ready' and r.get('status') == 'ok':
                    t = timestamp(r.get('timestamp'))
                    if t is not None and t <= cutoff:
                        ready[key].append({'at': iso(t), 'source': s['source'], 'kind': 'phase-completed'})

    parsed = {}
    def stream(sha, blob):
        if sha in parsed: return parsed[sha]
        calls, models, ids, invalid = [], set(), set(), 0
        first_user = None
        with extra_blobs.get(sha,raw/blob).open(errors='replace') as f:
            for line in f:
                try: r = json.loads(line)
                except ValueError:
                    invalid += 1
                    continue
                if not isinstance(r, dict): continue
                t = timestamp(r.get('timestamp'))
                if t is None or t > cutoff: continue
                typ = r.get('type')
                msg = r.get('message', {})
                if not isinstance(msg, dict): msg = {}
                if typ == 'user' and first_user is None:
                    content = msg.get('content', '')
                    if isinstance(content, list):
                        content = '\n'.join(b.get('text','') for b in content if isinstance(b,dict))
                    if isinstance(content,str): first_user = content.split('\n')[0]
                if msg.get('model'): models.add(msg['model'])
                blocks = []
                if typ in ['tool_started', 'tool_call']: blocks = [r]
                elif typ == 'assistant' and isinstance(msg.get('content'), list):
                    blocks = [b for b in msg['content'] if isinstance(b, dict) and b.get('type') == 'tool_use']
                elif typ == 'response_item' and isinstance(r.get('payload'), dict) and r['payload'].get('type') in ['function_call','custom_tool_call']:
                    blocks = [r['payload']]
                for b in blocks:
                    callid = b.get('id') or b.get('call_id')
                    if callid and callid in ids: continue
                    if callid: ids.add(callid)
                    calls.append(t)
        result = {'calls': sorted(calls), 'models': sorted(models), 'invalidLines': invalid,
                  '_firstUserLine': first_user}
        parsed[sha] = result
        return result

    streams = collections.defaultdict(dict)
    # Previously retained native/event streams remain observations, but not gold
    # run/attempt assignments. Their metrics are replayed with tool-ID dedup.
    previous_by_rel = {s['snapshot']:s for s in old['sources']}
    blob_by_sha = {s['sha256']:s['blob'] for s in m['sources']}
    for c in cohort:
        key = (c['repo'],c['task'])
        for s in c['streams']:
            if s['sha256'] not in blob_by_sha: continue
            metrics = stream(s['sha256'],blob_by_sha[s['sha256']])
            streams[key][s['sha256']] = {'source': s['source'], 'sha256':s['sha256'],
                'method':'previous-frozen-stream', **metrics}
    for x in index:
        for j in x['joins']:
            key = (j['repo'],j['task'])
            if key not in keys: continue
            if j['foreignFixtureCwd'] or j['ambiguousTaskJoin']: continue
            metrics = stream(x['sha256'],x['blob'])
            prior = streams[key].get(x['sha256'])
            if prior and j['method'] != 'exact-session-reference': continue
            streams[key][x['sha256']] = {'source':x['source'],'sha256':x['sha256'],
                'method':j['method'], **metrics}
    touches = json.loads((raw/'canonical-touches.json').read_text())
    rows = []
    for c in cohort:
        key = (c['repo'],c['task'])
        start = timestamp(c['firstCodingLaunch'])
        ends = sorted(ready[key], key=lambda r:timestamp(r['at']))
        ends = [r for r in ends if start is not None and timestamp(r['at']) >= start]
        end = timestamp(ends[0]['at']) if ends else None
        matches = []
        for s in streams[key].values():
            times = [t for t in s['calls'] if start is not None and t >= start and (end is None or t <= end)]
            stage_times = [t for t in s['calls'] if any(timestamp(r.get('startedAt')) is not None and
                timestamp(r.get('finishedAt')) is not None and timestamp(r['startedAt'])<=t<=timestamp(r['finishedAt'])
                for r in stages[key])]
            prompt = s.get('_firstUserLine') or ''
            matches.append({k:v for k,v in s.items() if k not in ['calls','_firstUserLine']} | {
                'matchingTaskLaunchPrompt': prompt.startswith('You are working on:') and '('+key[1]+')' in prompt,
                'toolCalls':len(s['calls']), 'call20At':iso(times[19]) if len(times)>=20 else None,
                'toolsInRecordedCodingWindows':len(stage_times),
                'call20InRecordedCodingWindow':len(stage_times)>=20})
        eligible = [s for s in matches if s['method'] != 'cwd-only-candidate' and s['call20At']]
        supplemental = [s for s in matches if s['method']=='cwd-only-candidate' and s['call20InRecordedCodingWindow']]
        tchs = [t for t in touches if t['task']==c['task'] and timestamp(t['at']) is not None
            and timestamp(t['at'])<=cutoff and source_keys.get(t['source'])==key]
        # No label from eval-copy classifier defaults alone; artifact narratives
        # are retained for the first reviewer to assess correction vs handoff.
        human = [t for t in tchs if t['classification']['attribution']=='human' and
            start is not None and timestamp(t['at'])>=start and (end is None or timestamp(t['at'])<end)]
        recovery = [t for t in human if t['sourceKind']=='.operator-intervention.json']
        rows.append({'repo':key[0],'task':key[1], 'originalStratum':c['auditStratum'],
            'firstCodingLaunch':c['firstCodingLaunch'], 'explicitReady':ends,
            'streams':matches, 'exactOrPreviousCall20':bool(eligible),
            'cwdCodingWindowCall20':bool(supplemental),
            'triangulatedCodingWindowCall20':any(s['matchingTaskLaunchPrompt'] and s['call20InRecordedCodingWindow'] for s in supplemental),
            'status':'transcript-and-ready-candidate' if eligible and ends else 'partial' if matches or by_task[key] else 'eval-or-reliability-only',
            'candidateRecoveryBeforeEndpoint':len(recovery),
            'recoveryEvidence':[{'at':t['at'],'source':t['source'],'sha256':t['sha256']} for t in recovery],
            'goldLabel':None,'evidenceSources':by_task[key]})
    dump('cohort.json',rows)
    dossiers=[]
    for case in sample:
        r=next(r for r in rows if (r['repo'],r['task'])==(case['repo'],case['task']))
        detail=[t for t in touches if t['task']==r['task'] and source_keys.get(t['source'])==(r['repo'],r['task'])]
        dossiers.append({**r,'operatorNarratives':detail,
            'firstReviewerLabel':'pending','secondReviewerLabel':'pending','adjudicatedGoldLabel':None})
    (raw/'review-dossiers.json').write_text(json.dumps(dossiers,indent=2)+'\n')
    with (OUT/'label-review.csv').open('w') as f:
        w=csv.writer(f)
        w.writerow(['repo','task','original_stratum','coding_launch','explicit_ready','recovered_call20',
            'cwd_candidate_call20','recovery_before_endpoint','reviewer1_label','reviewer1_reason',
            'reviewer2_label','reviewer2_reason','adjudicated_gold_label'])
        for r in dossiers:w.writerow([r['repo'],r['task'],r['originalStratum'],r['firstCodingLaunch'],
            r['explicitReady'][0]['at'] if r['explicitReady'] else '',r['exactOrPreviousCall20'],
            r['cwdCodingWindowCall20'],r['candidateRecoveryBeforeEndpoint'],'','','','',''])
    summary={'cutoff':old['capturedAt'],'frozenTaskArmKeys':len(rows),
        'statusCounts':dict(collections.Counter(r['status'] for r in rows)),
        'tasksWithPreviousOrExactCodingStreams':sum(any(s['method']!='cwd-only-candidate' for s in r['streams']) for r in rows),
        'tasksWithPreviousOrExactCall20':sum(r['exactOrPreviousCall20'] for r in rows),
        'explicitReadyAndPreviousOrExactCall20':sum(bool(r['explicitReady']) and r['exactOrPreviousCall20'] for r in rows),
        'additionalCwdCandidateCodingWindows':sum(r['cwdCodingWindowCall20'] and not r['exactOrPreviousCall20'] for r in rows),
        'additionalTriangulatedCodingWindows':sum(r['triangulatedCodingWindowCall20'] and not r['exactOrPreviousCall20'] for r in rows),
        'compressedHeadersSearched':compressed['headersSearched'] if compressed else 0,
        'compressedFilesRecovered':len(compressed['files']) if compressed else 0,
        'tasksWithRecoveryArtifactsBeforeEndpoint':sum(bool(r['candidateRecoveryBeforeEndpoint']) for r in rows),
        'sampleCases':len(dossiers),'independentReviewers':0,'goldLabels':0,
        'invalidEvidenceSources':invalid_sources,'traceEventCounts':dict(trace_events),
        'provenUnavailable':0,'predictiveEvaluation':'not run; label and independent-episode gates not met'}
    dump('summary.json',summary)
    print(json.dumps({k:v for k,v in summary.items() if k not in ['traceEventCounts','invalidEvidenceSources']},indent=2))


if __name__=='__main__':main()
