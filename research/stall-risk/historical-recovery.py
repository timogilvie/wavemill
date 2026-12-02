"""HOK-3477: recover evidence without changing the frozen task population or labels.

Raw bytes use a mode-0700 /private/tmp store, never the synced research directory.
Exact session references and cwd/time candidates are deliberately separate joins.
"""
import collections
import hashlib
import json
import os
import pathlib
import re
import sys
from datetime import datetime, timezone

from inventory import objects
from cohort import timestamp, iso

BASE = pathlib.Path(__file__).resolve().parent
OUT = BASE / 'historical-recovery'
RAW = pathlib.Path('/private/tmp/hok3477-historical-recovery')
UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', re.I)
EVIDENCE = {'.coding-result.json', '.planning-result.json', '.review-result.json',
            '.ready-result.json', '.session-ownership.jsonl', '.operator-events.jsonl',
            '.operator-intervention.json', '.terminal-history.jsonl', 'terminal-record.json',
            'trace.jsonl', '.head-moves.jsonl', '.challenge-aborted.json',
            '.coding-failure-handoff.json', 'operator-touches.jsonl'}


def dump(path, value):
    path.write_text(json.dumps(value, indent=2) + '\n')


def main():
    resume = '--resume-index' in sys.argv
    if (RAW.exists() or OUT.exists()) and not resume:
        raise SystemExit('Refusing to overwrite frozen recovery; use historical-review.py to replay')
    OUT.mkdir(exist_ok=resume)
    RAW.mkdir(mode=0o700, exist_ok=resume)
    (RAW / 'blobs').mkdir(exist_ok=resume)
    previous = json.loads((BASE / 'extraction-v2/manifest.json').read_text())
    canonical = json.loads((BASE / 'extraction-v2/canonical-audit.json').read_text())
    manifest = {'capturedAt': datetime.now(timezone.utc).isoformat(), 'rawRoot': str(RAW),
        'frozenPopulation': 'extraction-v2/cohort-evidence.json',
        'protocolSha256': hashlib.sha256((BASE / 'protocol.json').read_bytes()).hexdigest(),
        'sources': [], 'searchRoots': [], 'errors': [],
        'retentionNote': 'Mode-0700 independent copies in /private/tmp; not a durable non-temporary backup. No raw bytes in Dropbox research output.'}
    if resume:
        manifest = json.loads((OUT / 'manifest.json').read_text())
        manifest['reindexedAt'] = datetime.now(timezone.utc).isoformat()
        manifest['searchRoots'] = []
        manifest['errors'] = []
    sources = {s['source']:s for s in manifest['sources']}

    def capture(path, origin, expected=None):
        key = str(path)
        if key in sources:
            return sources[key]
        try:
            data = path.read_bytes()
            sha = hashlib.sha256(data).hexdigest()
            if expected and sha != expected:
                raise ValueError('Frozen source hash mismatch')
            blob = RAW / 'blobs' / sha
            if not blob.exists():
                blob.write_bytes(data)
                blob.chmod(0o600)
            r = {'source': key, 'origin': origin, 'sha256': sha, 'bytes': len(data),
                 'blob': str(blob.relative_to(RAW))}
            sources[key] = r
            manifest['sources'].append(r)
            return r
        except (OSError, ValueError) as e:
            manifest['errors'].append({'path': key, 'error': str(e)})
            return None

    for s in previous['sources']:
        r = capture(pathlib.Path(previous['snapshotRoot']) / s['snapshot'], 'frozen-v2', s['sha256'])
        if r:
            r['previousSnapshot'] = s['snapshot']
            r['originalSource'] = s['source']
    print('Preserved frozen sources', len(sources), flush=True)

    roots = [(pathlib.Path.home() / '.claude/projects', 'claude'),
             (pathlib.Path.home() / '.claude/backups', 'claude-backup'),
             (pathlib.Path.home() / '.codex/sessions', 'codex'),
             (pathlib.Path.home() / '.codex/archived_sessions', 'codex-archive')]
    for repo in previous['repositories']:
        p = pathlib.Path(repo['repo'])
        roots.extend([(p / '.wavemill', 'repo-evidence'), (p / 'worktrees', 'worktree'),
                      (p / 'features', 'live'), (p / 'bugs', 'live')])
    # Only known captured incidents, not arbitrary test worlds in /tmp.
    roots.append((pathlib.Path('/private/tmp/hok3474-readiness-20261112'), 'prior-readiness'))
    files = {}
    prune = {'.git', 'node_modules', '.venv', 'vendor', 'tests', 'fixtures', 'fakes', '.cache'}
    for root, kind in roots:
        info = {'path': str(root), 'kind': kind, 'exists': root.is_dir(), 'filesExamined': 0}
        manifest['searchRoots'].append(info)
        def err(e): manifest['errors'].append({'path': str(root), 'error': str(e)})
        for directory, dirs, names in os.walk(root, onerror=err, followlinks=False):
            dirs[:] = [d for d in dirs if d not in prune]
            for name in names:
                info['filesExamined'] += 1
                p = pathlib.Path(directory) / name
                if p.is_symlink():
                    continue
                if name.endswith('.jsonl'):
                    files[str(p)] = kind
                if name in EVIDENCE or name.startswith('.retry-') or name in ['workflow-state.json', 'tombstones.jsonl']:
                    # Side evidence supplements labels, never creates independent observations.
                    capture(p, kind)
        print('Searched', kind, root, info['filesExamined'], flush=True)

    refs = collections.defaultdict(set)
    cwd_tasks = collections.defaultdict(set)
    frozen_cohort = json.loads((BASE / 'extraction-v2/cohort-evidence.json').read_text())
    task_keys = {(x['repo'], x['task']) for x in frozen_cohort}
    stages = collections.defaultdict(list)
    for repo in canonical:
        rn = pathlib.Path(repo['repo']).name
        for t in repo['tasks']:
            for r in (t.get('ownership') or {}).get('rows', []):
                if r.get('kind') == 'coding' or r.get('stage') == 'coding':
                    refs[(rn, t['name'])].add(r['sessionRef'])
                    if r.get('cwd'):
                        cwd_tasks[r['cwd']].add((rn, t['name']))
        p = pathlib.Path(previous['snapshotRoot']) / rn / 'evals.jsonl'
        if p.exists():
            for r in objects(p.read_text()):
                for ec in r.get('executionEconomics', []) or []:
                    for s in ec.get('sessions', []):
                        if (s.get('stageRole') or {}).get('value') == 'coding':
                            refs[(rn, r.get('issueId'))].add(s['sessionId'])
    for s in previous['sources']:
        parts = pathlib.Path(s['snapshot']).parts
        if len(parts) == 4 and parts[1] == 'artifacts':
            key = (parts[0], parts[2])
            p = pathlib.Path(previous['snapshotRoot']) / s['snapshot']
            if parts[-1] == 'terminal-record.json':
                r = json.loads(p.read_text())
                if r.get('worktree'): cwd_tasks[r['worktree']].add(key)
            if parts[-1] == '.coding-result.json':
                stages[key].append(json.loads(p.read_text()))
    sid_tasks = collections.defaultdict(set)
    for key, values in refs.items():
        for sid in values: sid_tasks[sid].add(key)

    # Frozen streams are always retained. Newly found streams require an explicit
    # reference or exact recorded cwd. Time/cwd candidates are NOT owned sessions.
    index = []
    for path, origin in sorted(files.items()):
        p = pathlib.Path(path)
        ids = {p.stem, *UUID.findall(p.name)}
        exact = set().union(*(sid_tasks.get(sid, set()) for sid in ids))
        cwd = None
        first_at = None
        header_ids = set()
        try:
            with p.open(errors='replace') as f:
                for _ in range(12):
                    line = f.readline(262144)
                    if not line: break
                    try: r = json.loads(line)
                    except ValueError: continue
                    meta = r.get('payload') if r.get('type') == 'session_meta' else r
                    if not isinstance(meta, dict): continue
                    cwd = cwd or meta.get('cwd') or meta.get('worktreePath')
                    first_at = first_at or timestamp(r.get('timestamp'))
                    for k in ['sessionId', 'session_id', 'id']:
                        if isinstance(meta.get(k), str) and (k != 'id' or r.get('type') == 'session_meta'):
                            header_ids.add(meta[k])
        except OSError as e:
            manifest['errors'].append({'path': path, 'error': str(e)})
            continue
        for sid in header_ids: exact.update(sid_tasks.get(sid, set()))
        candidates = cwd_tasks.get(cwd, set())
        # Reject known fixture cwd launches even when a copied ref happens to match.
        fixture = bool(cwd and ('/tmp.' in cwd or '/tests/' in cwd or '/fixtures/' in cwd))
        if not exact and not candidates: continue
        source = capture(p, origin)
        if not source: continue
        joins = []
        for key in sorted(exact | candidates):
            if key not in task_keys: continue
            window = any(timestamp(r.get('startedAt')) is not None and
                timestamp(r.get('finishedAt')) is not None and first_at is not None and
                timestamp(r['startedAt']) - 60000 <= first_at <= timestamp(r['finishedAt'])
                for r in stages[key])
            joins.append({'repo': key[0], 'task': key[1],
                'method': 'exact-session-reference' if key in exact else 'cwd-only-candidate',
                'headerInRecordedCodingWindow': window, 'foreignFixtureCwd': fixture,
                'ambiguousTaskJoin': len(exact if key in exact else candidates) != 1})
        index.append({'source': path, 'sha256': source['sha256'], 'blob': source['blob'],
            'cwd': cwd, 'headerAt': iso(first_at), 'origin': origin, 'joins': joins,
            'matchedSessionRefs': sorted((ids | header_ids) & sid_tasks.keys())})
    dump(OUT / 'transcript-index.json', index)
    dump(OUT / 'reference-search.json', [{'repo': k[0], 'task': k[1], 'sessionRef': sid,
        'matches': [x['sha256'] for x in index if any(j['repo'] == k[0] and j['task'] == k[1]
            and j['method'] == 'exact-session-reference' for j in x['joins'])
            and sid in x['matchedSessionRefs']]}
        for k in sorted(refs) for sid in sorted(refs[k])])
    manifest['searchExclusions'] = ['No remote backup/Time Machine restore or deleted-file forensics',
        'No arbitrary /tmp test-world scanning', 'No new launched tasks added to the frozen population',
        'No fixture copies counted as independent observations', 'No session ownership inferred from cwd/time alone']
    dump(OUT / 'manifest.json', manifest)
    summary = {'preservedSources': len(manifest['sources']), 'uniqueBlobs': len(list((RAW/'blobs').iterdir())),
        'indexedTranscriptFiles': len(index), 'referencePairs': sum(map(len, refs.values())),
        'exactTasks': len({(j['repo'],j['task']) for x in index for j in x['joins'] if j['method']=='exact-session-reference' and not j['foreignFixtureCwd'] and not j['ambiguousTaskJoin']}),
        'cwdCandidateTasks': len({(j['repo'],j['task']) for x in index for j in x['joins'] if j['method']=='cwd-only-candidate'}),
        'errors': len(manifest['errors']), 'goldLabels': 0}
    dump(OUT/'capture-summary.json',summary)
    print(json.dumps(summary), flush=True)


if __name__ == '__main__': main()
