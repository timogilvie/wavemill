"""Move the completed recovery's copies to a private, non-synced durable store.

Fixed source/destination, no overwrite, SHA-256 verification before manifest switch.
Requires filesystem permission outside the workspace; does not delete /tmp copies.
"""
import hashlib
import json
import pathlib
import shutil

out=pathlib.Path(__file__).resolve().parent/'historical-recovery'
manifest=json.loads((out/'manifest.json').read_text())
source=pathlib.Path(manifest['rawRoot'])
dest=pathlib.Path.home()/'.local/share/wavemill/research/hok3477-historical-recovery'
if dest.exists():raise SystemExit('Destination exists; refusing to overwrite evidence')
dest.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
shutil.copytree(source,dest)
dest.chmod(0o700)
for p in dest.rglob('*'):
    p.chmod(0o700 if p.is_dir() else 0o600)
for sha in {s['sha256'] for s in manifest['sources']}:
    if hashlib.sha256((dest/'blobs'/sha).read_bytes()).hexdigest()!=sha:
        raise SystemExit('Copy verification failed: '+sha)
manifest['originalTemporaryRawRoot']=str(source)
manifest['rawRoot']=str(dest)
manifest['retentionNote']='Verified private non-synced durable copies; original temporary copies retained. Owner-only directory access.'
(out/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
report=(out/'report.txt').read_text().replace(str(source),str(dest)).replace(
 'Protected independent copies; temporary until moved to a non-synced durable store.',
 'Verified protected independent copies in a non-synced durable store.')
(out/'report.txt').write_text(report)
shutil.copytree(out,dest/'analysis')
print(json.dumps({'durableRoot':str(dest),'verifiedBlobs':len({s['sha256'] for s in manifest['sources']}),'mode':'0700'}))
