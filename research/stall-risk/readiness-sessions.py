"""Locate retained transcripts by exact owned session ID, including provider homes.

This audit checks paths beyond the production reader and records discrepancies;
it does not alter that reader or classify humans from message text.
"""
import collections
import hashlib
import json
import pathlib
from datetime import datetime, timezone

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = pathlib.Path(__file__).resolve().parent / 'readiness'
manifest = json.loads((OUT / 'manifest.json').read_text())
SNAP = pathlib.Path(manifest['snapshot'])
selection = json.loads((OUT / 'selection.json').read_text())
canonical = json.loads((SNAP / 'canonical-readiness.json').read_text())


def ms(value):
    if isinstance(value, (int, float)):
        return value if value > 10**12 else value * 1000
    try:
        return datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp() * 1000
    except (ValueError, TypeError, AttributeError):
        return None


def iso(value):
    return datetime.fromtimestamp(value / 1000, timezone.utc).isoformat() if value is not None else None


index = collections.defaultdict(list)
for base in [pathlib.Path.home() / '.claude/projects', pathlib.Path.home() / '.codex/sessions']:
    for p in base.rglob('*.jsonl'):
        index[p.stem].append(p)
for base in [ROOT, *[pathlib.Path(r['worktree']) for r in selection['runs'] if r.get('worktree')]]:
    for p in (base / '.wavemill/runs').glob('*/providers/deepseek/home/.claude/projects/*/*.jsonl'):
        index[p.stem].append(p)

results = []
raw = []
for run, evidence in zip(selection['runs'], canonical):
    assert run['issue'] == evidence['issue']
    items = []
    foreign = []
    for row in evidence['rawLaunches']:
        if row.get('kind') == 'coding' and row.get('cwd') != run.get('worktree'):
            foreign.append(row)
        sid = row['sessionRef']
        files = []
        if row['harness'] == 'native':
            # Runtime native session ID and transcript basename differ by prefix.
            stage = row.get('stage') or row.get('kind')
            name = f'{stage}-{run["issue"]}.jsonl'
            p = SNAP / 'runs' / run['issue'] / 'native-transcripts' / name
            if p.exists():
                files.append(p)
        else:
            files.extend(index.get(sid, []))
            if row['harness'] == 'codex':
                files.extend(p for stem, paths in index.items() if stem.endswith('-' + sid) for p in paths)
        files = sorted(set(files))
        coding = row.get('stage') == 'coding' and row.get('kind') in ['coding', 'native-arm']
        is_foreign = row in foreign
        item = {'sessionRef': sid, 'stage': row.get('stage'), 'kind': row.get('kind'),
                'launchAt': row.get('launchedAt'), 'attemptId': row.get('attemptId'),
                'coding': coding, 'foreignCwd': is_foreign, 'files': []}
        for p in files:
            data = p.read_bytes()
            sha = hashlib.sha256(data).hexdigest()
            dest = SNAP / 'transcripts' / sha / p.name
            if not dest.exists():
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
                manifest['sources'].append({'source': str(p), 'snapshot': str(dest.relative_to(SNAP)),
                    'sha256': sha, 'bytes': len(data)})
            calls = {}
            first_at, last_at = None, None
            invalid = 0
            start_count = 0
            run_ids = set()
            for line in data.decode().splitlines():
                try:
                    r = json.loads(line)
                except ValueError:
                    invalid += 1
                    continue
                at = ms(r.get('timestamp'))
                if at is not None:
                    first_at = min(first_at, at) if first_at is not None else at
                    last_at = max(last_at, at) if last_at is not None else at
                if r.get('runId') or r.get('run_id'):
                    run_ids.add(r.get('runId') or r.get('run_id'))
                typ = r.get('type')
                start_count += typ == 'session_started'
                tool_rows = []
                if typ == 'tool_started':
                    tool_rows = [(r.get('toolCallId'), r)]
                elif typ == 'assistant':
                    content = r.get('message', {}).get('content', [])
                    if isinstance(content, list):
                        tool_rows = [(b.get('id'), b) for b in content if isinstance(b, dict) and b.get('type') == 'tool_use']
                elif typ == 'response_item' and r.get('payload', {}).get('type') in ['function_call', 'custom_tool_call']:
                    payload = r['payload']
                    tool_rows = [(payload.get('call_id'), payload)]
                for call_id, _ in tool_rows:
                    if at is not None and call_id:
                        calls.setdefault(call_id, at)
            ordered = sorted(t for t in calls.values() if t >= ms(run['selectedLaunchAt']))
            provider = '/providers/deepseek/' in str(p)
            canonical_found = str(p.parent) in evidence['discoveredProjectDirs'] if row['harness'] == 'claude-code' else None
            file_info = {'source': str(p), 'snapshot': str(dest.relative_to(SNAP)), 'sha256': sha,
                'toolCallsAfterRunLaunch': len(ordered), 'call20At': iso(ordered[19]) if len(ordered) >= 20 else None,
                'firstAt': iso(first_at), 'lastAt': iso(last_at), 'nativeSessionStarts': start_count,
                'invalidLines': invalid, 'runIdsPresent': sorted(run_ids), 'providerHome': provider,
                'foundByCanonicalProjectsReader': canonical_found}
            item['files'].append(file_info)
        items.append(item)
    # Duplicate files/launches do not become extra independent runs.
    coding_items = [i for i in items if i['coding'] and not i['foreignCwd']]
    coding_items.sort(key=lambda i: ms(i['launchAt']))
    coding_files = {f['sha256']: f for i in coding_items for f in i['files']}
    landmarks = sorted(f['call20At'] for f in coding_files.values() if f['call20At'])
    first = coding_items[0] if coding_items else None
    first_landmarks = sorted(f['call20At'] for f in first['files'] if f['call20At']) if first else []
    first_call20 = first_landmarks[0] if first_landmarks else None
    if first_call20 and len(coding_items) > 1 and ms(first_call20) >= ms(coding_items[1]['launchAt']):
        first_call20 = None
    row = {'issue': run['issue'], 'runId': run['runId'], 'productionCodingLaunches': len(coding_items),
        'distinctCodingFilesFound': len(coding_files), 'call20At': landmarks[0] if landmarks else None,
        'firstCodingLaunchAt': first['launchAt'] if first else None,
        'firstCodingSessionFound': bool(first and first['files']),
        'initialCall20AtBeforeRelaunch': first_call20,
        'foreignCodingRows': len(foreign),
        'providerCodingFilesMissedByCanonicalReader': sum(f['providerHome'] and f['foundByCanonicalProjectsReader'] is False for f in coding_files.values()),
        'codingTranscriptRunIdPresent': any(f['runIdsPresent'] for f in coding_files.values())}
    results.append(row)
    raw.append({'issue': run['issue'], 'items': items, 'foreignRows': foreign})
(SNAP / 'session-audit-detail.json').write_text(json.dumps(raw, indent=2) + '\n')
(OUT / 'sessions.json').write_text(json.dumps(results, indent=2) + '\n')
manifest['transcriptsCapturedAt'] = datetime.now(timezone.utc).isoformat()
(OUT / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
print(json.dumps(results, indent=2))
