"""Supplement the manifest with retained coding transcripts; raw content stays local."""
import json
import pathlib
from datetime import datetime, timezone
from inventory import OUT, digest

manifest = json.loads((OUT / 'manifest.json').read_text())
snap = pathlib.Path(manifest['snapshotRoot'])
if manifest.get('sessionsCapturedAt'):
    raise SystemExit('Coding transcript supplement already captured')
sources = []
for repo in manifest['repositories']:
    root = pathlib.Path(repo['repo'])
    for p in (root / '.wavemill/runs').glob('*/native-sessions/*coding*.jsonl'):
        sources.append((p, pathlib.Path(repo['snapshot']) / 'native-transcripts' / p.parent.parent.name / p.name))
    for p in (root / '.wavemill/evals/artifacts').glob('*/native-sessions/*coding*.jsonl'):
        sources.append((p, pathlib.Path(repo['snapshot']) / 'archived-native-transcripts' / p.parent.parent.name / p.name))
paths = json.loads((snap / 'coding-session-paths.json').read_text())
for task, sid, path in paths:
    p = pathlib.Path(path)
    sources.append((p, pathlib.Path('external-transcripts') / sid / p.name))
seen = set()
for p, target in sources:
    if target in seen:
        continue
    seen.add(target)
    data = p.read_bytes()
    dest = snap / target
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)
    manifest['sources'].append({'source': str(p), 'snapshot': str(target),
        'bytes': len(data), 'sha256': digest(data)})
manifest['sessionsCapturedAt'] = datetime.now(timezone.utc).isoformat()
(OUT / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
print(json.dumps({'codingTranscriptFiles': len(seen), 'bytes': sum((snap / t).stat().st_size for t in seen)}))
