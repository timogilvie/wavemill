"""Reproduce exact-reference transcript discovery, without inspecting message text."""
import json
import pathlib
from inventory import OUT

manifest = json.loads((OUT / 'manifest.json').read_text())
snap = pathlib.Path(manifest['snapshotRoot'])
canonical = json.loads((OUT / 'canonical-audit.json').read_text())
index = []
for root in [pathlib.Path.home() / '.claude/projects', pathlib.Path.home() / '.codex/sessions']:
    index.extend(root.rglob('*.jsonl'))
refs = set()
for repo in canonical:
    rows = [json.loads(line) for line in (snap / pathlib.Path(repo['repo']).name / 'evals.jsonl').open() if line.strip()]
    for row in rows:
        for economics in row.get('executionEconomics', []) or []:
            for session in economics.get('sessions', []):
                if session.get('stageRole', {}).get('value') == 'coding':
                    refs.add((row.get('issueId'), session['sessionId']))
    for task in repo['tasks']:
        for row in (task.get('ownership') or {}).get('rows', []):
            if row.get('stage') == 'coding' or row.get('kind') == 'coding':
                refs.add((task['name'], row['sessionRef']))
found = []
for task, sid in sorted(refs):
    paths = sorted(p for p in index if p.stem == sid or p.stem.endswith('-' + sid))
    if paths:
        found.append([task, sid, str(paths[0])])
output = snap / 'coding-session-paths.json'
if output.exists():
    old = json.loads(output.read_text())
    print(json.dumps({'references': len(refs), 'found': len(found),
                      'matchesFrozenDiscovery': sorted(found) == sorted(old)}))
else:
    output.write_text(json.dumps(found, indent=2) + '\n')
    print(json.dumps({'references': len(refs), 'found': len(found)}))
