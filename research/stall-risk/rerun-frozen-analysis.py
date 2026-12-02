"""Replay the discovery-v2 snapshot and compare it to the frozen first pass."""
import importlib.util
import json
import pathlib
import sys

BASE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(BASE))
from cohort import timestamp
from inventory import objects


def explicit_windows(directory):
    manifest = json.loads((directory / 'manifest.json').read_text())
    snapshot = pathlib.Path(manifest['snapshotRoot'])
    ends = {}
    for trace in json.loads((snapshot / 'trace-records.json').read_text()):
        for row in trace['records']:
            if row.get('phase') == 'ready' and row.get('event') == 'phase_completed' and row.get('status') == 'ok':
                ends.setdefault((trace['repo'], trace['task']), []).append(timestamp(row['timestamp']))
    for source in manifest['sources']:
        parts = pathlib.Path(source['snapshot']).parts
        if len(parts) == 4 and parts[1] == 'artifacts' and parts[-1] == '.ready-result.json':
            row = json.loads((snapshot / source['snapshot']).read_text())
            if row.get('status') == 'completed' and row.get('finishedAt'):
                ends.setdefault((parts[0], parts[2]), []).append(timestamp(row['finishedAt']))
    count = 0
    for row in json.loads((directory / 'cohort-evidence.json').read_text()):
        start = timestamp(row['firstCodingLaunch'])
        ready = [t for t in ends.get((row['repo'], row['task']), []) if t is not None and start is not None and t >= start]
        if ready and any(timestamp(s['call20At']) is not None and start <= timestamp(s['call20At']) <= min(ready) for s in row['streams']):
            count += 1
    return count


if '--compare-only' not in sys.argv:
    for name in ['analyze', 'cohort']:
        spec = importlib.util.spec_from_file_location(name, BASE / (name + '.py'))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.OUT = BASE / 'extraction-v2'
        module.main()
output = BASE / 'extraction-v2'
comparison = json.loads((output / 'comparison.json').read_text())
comparison['explicitReadyWindowAndCall20'].update(before=explicit_windows(BASE), after=explicit_windows(output))
(output / 'comparison.json').write_text(json.dumps(comparison, indent=2) + '\n')
print(json.dumps({k:v for k,v in comparison.items() if k != 'codeFiles'}, indent=2))
