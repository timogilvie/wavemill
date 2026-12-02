"""Read-only source inventory. Writes frozen local evidence and derived counts only.

Run from the Wavemill checkout: python3 research/stall-risk/inventory.py
Raw evidence stays in /private/tmp; no production state or model is modified.
"""
import collections
import hashlib
import json
import pathlib
import sqlite3
import subprocess
from datetime import datetime, timezone

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = pathlib.Path(__file__).resolve().parent
SNAP = pathlib.Path('/private/tmp/hok3474-stall-risk-20261112')


def objects(text):
    """Historical trace.jsonl contains concatenated pretty JSON and JSONL."""
    decoder = json.JSONDecoder()
    pos = 0
    while pos < len(text):
        while pos < len(text) and text[pos].isspace():
            pos += 1
        if pos == len(text):
            return
        value, pos = decoder.raw_decode(text, pos)
        yield value


def digest(data):
    return hashlib.sha256(data).hexdigest()


def main():
    # Refuse to overwrite the frozen source snapshot on a second invocation.
    if SNAP.exists():
        raise SystemExit(f'Snapshot already exists: {SNAP}; use analyze.py to replay it')
    SNAP.mkdir()
    config = json.loads((ROOT / '.wavemill-config.json').read_text())
    repos = [ROOT] + [pathlib.Path(p) for p in config['eval']['aggregation']['repos']]
    manifest = {
        'capturedAt': datetime.now(timezone.utc).isoformat(),
        'checkout': str(ROOT),
        'head': subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', 'HEAD'], text=True).strip(),
        'protocolSha256': digest((OUT / 'protocol.json').read_bytes()),
        'snapshotRoot': str(SNAP), 'sources': [], 'repositories': [],
        'excluded': 'fixtures, backups and routing exports excluded from primary cohort',
        'notes': 'Sequential per-file capture, not an atomic cross-file snapshot. Each captured byte stream is hashed.',
    }

    def capture(path, target):
        data = path.read_bytes()
        dest = SNAP / target
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        manifest['sources'].append({'source': str(path), 'snapshot': str(target),
                                    'bytes': len(data), 'sha256': digest(data)})
        return data

    evidence_names = {
        'trace.jsonl', 'terminal-record.json', '.session-ownership.jsonl',
        '.operator-events.jsonl', '.operator-intervention.json', '.terminal-history.jsonl',
        '.coding-result.json', '.planning-result.json', '.review-result.json', '.ready-result.json',
        '.head-moves.jsonl', '.challenge-aborted.json', '.coding-failure-handoff.json',
        '.coding-uncommitted-output.resolved.jsonl', '.plan-packet-hash',
    }
    for repo in repos:
        conf = repo / '.wavemill-config.json'
        ec = json.loads(conf.read_text()).get('eval', {}) if conf.exists() else {}
        evaldir = repo / ec.get('evalsDir', '.wavemill/evals')
        info = {'repo': str(repo), 'evalDir': str(evaldir), 'snapshot': repo.name,
                'evalExists': (evaldir / 'evals.jsonl').exists()}
        if conf.exists():
            capture(conf, pathlib.Path(repo.name) / 'config.json')
        for name in ['evals.jsonl', 'reliability-records.jsonl']:
            p = evaldir / name
            if p.exists():
                capture(p, pathlib.Path(repo.name) / name)
        counts = collections.Counter()
        archive = evaldir / 'artifacts'
        for task in sorted(archive.iterdir()) if archive.exists() else []:
            if not task.is_dir():
                continue
            # Direct task artifacts only: nested replay fixtures are not observations.
            for p in sorted(task.iterdir()):
                if p.is_file() and (p.name in evidence_names or p.name.startswith('.retry-')):
                    capture(p, pathlib.Path(repo.name) / 'artifacts' / task.name / p.name)
                    counts[p.name] += 1
        info['artifactFiles'] = dict(counts)
        # Copy live task evidence as a separate source; never conflate with archives.
        live_dirs = []
        for kind in ['features', 'bugs']:
            base = repo / kind
            if base.exists():
                live_dirs += [p for p in base.iterdir() if p.is_dir()]
        wtroot = repo / 'worktrees'
        if wtroot.exists():
            for wt in wtroot.iterdir():
                for kind in ['features', 'bugs']:
                    base = wt / kind
                    if base.exists():
                        live_dirs += [p for p in base.iterdir() if p.is_dir()]
        live_count = 0
        for n, task in enumerate(sorted(set(live_dirs))):
            for p in task.iterdir():
                if p.is_file() and (p.name in evidence_names or p.name.startswith('.retry-')):
                    capture(p, pathlib.Path(repo.name) / 'live' / str(n) / p.name)
                    live_count += 1
        info['liveEvidenceFiles'] = live_count
        events = repo / '.wavemill/session-events'
        if events.exists():
            for p in sorted(events.glob('*.jsonl')):
                capture(p, pathlib.Path(repo.name) / 'session-events' / p.name)
        ledger = repo / '.wavemill/ledger.sqlite'
        if ledger.exists():
            # SQLite backup gives a consistent read transaction without writing its source.
            uri = ledger.resolve().as_uri() + '?mode=ro&immutable=1'
            src = sqlite3.connect(uri, uri=True)
            destpath = SNAP / repo.name / 'ledger.sqlite'
            dst = sqlite3.connect(destpath)
            src.backup(dst)
            dst.close()
            src.close()
            manifest['sources'].append({'source': str(ledger),
                'snapshot': str(destpath.relative_to(SNAP)), 'bytes': destpath.stat().st_size,
                'sha256': digest(destpath.read_bytes()),
                'note': 'SQLite backup from read-only immutable handle; source has no WAL sidecar at capture'})
        manifest['repositories'].append(info)
    (OUT / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(json.dumps({'snapshot': str(SNAP), 'sources': len(manifest['sources']),
                      'bytes': sum(s['bytes'] for s in manifest['sources'])}))


if __name__ == '__main__':
    main()
