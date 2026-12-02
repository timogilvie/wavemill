"""Freeze the newest ten recorded run identities without selecting on outcome."""
import hashlib
import json
import pathlib
import subprocess
from datetime import datetime, timezone

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = pathlib.Path(__file__).resolve().parent / 'readiness'
SNAP = pathlib.Path('/private/tmp/hok3474-readiness-20261112')


def main():
    OUT.mkdir(exist_ok=True)
    if SNAP.exists():
        raise SystemExit('Readiness snapshot already exists; do not overwrite frozen selection')
    SNAP.mkdir()
    sources = []

    def capture(p, rel):
        if not p.is_file():
            return None
        data = p.read_bytes()
        target = SNAP / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        sources.append({'source': str(p), 'snapshot': str(rel), 'bytes': len(data),
                        'sha256': hashlib.sha256(data).hexdigest()})
        return target

    statefile = capture(ROOT / '.wavemill/workflow-state.json', pathlib.Path('state.json'))
    state = json.loads(statefile.read_text())
    runs = {}

    def walk(value, origin):
        if isinstance(value, dict):
            if value.get('runId') and value.get('issue'):
                runs.setdefault(value['runId'], {**value, 'selectionSource': origin})
            for child in value.values():
                walk(child, origin)
        elif isinstance(value, list):
            for child in value:
                walk(child, origin)

    walk(state.get('terminalTaskHistory', {}), 'state terminal history')
    walk(state.get('terminalTaskTombstones', {}), 'state tombstones')
    archive = ROOT / '.wavemill/state-archive/tombstones.jsonl'
    if archive.exists():
        target = capture(archive, pathlib.Path('state-archive-tombstones.jsonl'))
        for line in target.open():
            try:
                walk(json.loads(line), 'archived tombstones')
            except ValueError:
                pass
    for key, row in state['tasks'].items():
        if row.get('runId'):
            runs[row['runId']] = {**row, 'issue': key, 'selectionSource': 'live task row'}
    ordered = sorted(runs.values(), key=lambda r: int(r['runId'].split(':')[-1]), reverse=True)
    selected = ordered[:10]
    for i, run in enumerate(selected, 1):
        run['rank'] = i
        run['selectedLaunchAt'] = datetime.fromtimestamp(int(run['runId'].split(':')[-1]), timezone.utc).isoformat()
        issue, slug = run['issue'], run.get('slug')
        roots = [('archive', ROOT / '.wavemill/evals/artifacts' / issue)]
        wt = pathlib.Path(run.get('worktree') or ROOT / 'worktrees' / (slug or 'missing'))
        run['worktreeExists'] = wt.is_dir()
        if wt.is_dir():
            run['worktreeGit'] = {}
            for key, args in [('branch', ['branch', '--show-current']), ('head', ['rev-parse', 'HEAD'])]:
                result = subprocess.run(['git', '-C', str(wt), *args], capture_output=True, text=True)
                run['worktreeGit'][key] = result.stdout.strip() if result.returncode == 0 else None
        for base in [wt, ROOT]:
            for kind in ['features', 'bugs']:
                if slug:
                    roots.append(('live' if base == wt else 'main-feature', base / kind / slug))
        run['evidenceDirs'] = []
        for kind, directory in roots:
            if not directory.is_dir():
                continue
            rel = pathlib.Path('runs') / issue / kind
            run['evidenceDirs'].append({'kind': kind, 'source': str(directory), 'snapshot': str(rel)})
            for p in sorted(directory.iterdir()):
                if p.is_file() and (p.suffix in ['.json', '.jsonl'] or p.name.startswith('.retry-') or p.name in ['.coding-complete', '.review-complete', '.plan-packet-hash']):
                    capture(p, rel / p.name)
        for name in ['planning', 'coding', 'review']:
            p = ROOT / '.wavemill/runs/wavemill/native-sessions' / f'{name}-{issue}.jsonl'
            capture(p, pathlib.Path('runs') / issue / 'native-transcripts' / p.name)
        for phase in ['planning', 'coding', 'review']:
            p = ROOT / '.wavemill/session-events' / f'wavemill-{phase}-{issue}.jsonl'
            capture(p, pathlib.Path('runs') / issue / 'session-events' / p.name)
        for p in (ROOT / '.wavemill/logs').glob(f'*{issue}*'):
            if p.is_file():
                capture(p, pathlib.Path('runs') / issue / 'logs' / p.name)
    for name in ['evals.jsonl', 'reliability-records.jsonl']:
        capture(ROOT / '.wavemill/evals' / name, pathlib.Path(name))
    for name in ['wavemill-monitor.sh', 'wavemill-mill-status.log']:
        capture(pathlib.Path('/tmp') / name, pathlib.Path('runtime') / name)
    # Whitelisted environment fields only: never capture credentials.
    names = {'REPO_DIR', 'TOOLS_DIR', 'LIB_DIR', 'WAVEMILL_LIB_DIR', 'WAVEMILL_RUN_EPOCH', 'STATE_FILE', 'BASH_ENV'}
    environment = [line for line in pathlib.Path('/tmp/wavemill-monitor.env').read_text().splitlines()
                   if line.split('=', 1)[0] in names]
    (SNAP / 'runtime/environment-paths.txt').write_text('\n'.join(environment) + '\n')
    selection = {'capturedAt': datetime.now(timezone.utc).isoformat(),
        'population': 'Distinct runIds found in frozen live task rows, state terminal history/tombstones and archived tombstones; latest ten by runId launch epoch. No outcome filtering. Missing-ID launches cannot enter this frame.',
        'recordedRuns': len(runs), 'runs': selected}
    (OUT / 'selection.json').write_text(json.dumps(selection, indent=2) + '\n')
    (OUT / 'manifest.json').write_text(json.dumps({'snapshot': str(SNAP), 'sources': sources}, indent=2) + '\n')
    print(json.dumps({'recordedRuns': len(runs), 'runs': [(r['issue'], r['selectedLaunchAt']) for r in selected], 'sources': len(sources)}, indent=2))


if __name__ == '__main__':
    main()
