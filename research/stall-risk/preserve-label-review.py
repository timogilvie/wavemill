"""Preserve the completed independent review in the existing private evidence store.

Fixed task paths, no deletion, no replacement of earlier reviews. This command
needs permission to write outside the workspace. All sources are prepared first.
"""
import hashlib
import json
import pathlib
import shutil

BASE=pathlib.Path(__file__).resolve().parent
OUT=BASE/'historical-recovery/label-validation'
SOURCE=pathlib.Path('/private/tmp/hok3477-independent-review-20261113.json')
CLARIFICATION=pathlib.Path('/private/tmp/hok3477-review-clarifications-20261113.json')
PACKET=pathlib.Path('/private/tmp/hok3477-blind-review-20261113')
DEST=pathlib.Path.home()/'.local/share/wavemill/research/hok3477-historical-recovery/label-validation-20261113'
if DEST.exists():raise SystemExit('Refusing to overwrite an earlier review archive')
comparison=json.loads((OUT/'independent-comparison.json').read_text())
if hashlib.sha256(SOURCE.read_bytes()).hexdigest()!=comparison['summary']['reviewFileSha256']:
    raise SystemExit('Review changed after comparison')
DEST.mkdir(mode=0o700)
SOURCE.chmod(0o600)
shutil.copy2(SOURCE,DEST/'independent-review.json')
if CLARIFICATION.exists():
    if hashlib.sha256(CLARIFICATION.read_bytes()).hexdigest()!=comparison['summary'].get('clarificationsSha256'):
        raise SystemExit('Clarification changed after comparison')
    CLARIFICATION.chmod(0o600)
    shutil.copy2(CLARIFICATION,DEST/'post-review-clarifications.json')
shutil.copytree(PACKET,DEST/'blinded-packet')
archive_index=json.loads((DEST/'blinded-packet/index.json').read_text())
shutil.copy2(DEST/'blinded-packet/index.json',DEST/'blinded-packet/index.original.json')
for row in archive_index:
    copied=DEST/'blinded-packet'/pathlib.Path(row['packet']).name
    if hashlib.sha256(copied.read_bytes()).hexdigest()!=row['sha256']:
        raise SystemExit('Packet copy checksum mismatch')
    row['packet']=str(copied)
(DEST/'blinded-packet/index.json').write_text(json.dumps(archive_index,indent=2)+'\n')
shutil.copytree(OUT,DEST/'analysis')
for p in DEST.rglob('*'):p.chmod(0o700 if p.is_dir() else 0o600)
pairs=[(SOURCE,DEST/'independent-review.json')]
if CLARIFICATION.exists():pairs.append((CLARIFICATION,DEST/'post-review-clarifications.json'))
for source,target in pairs:
    if hashlib.sha256(source.read_bytes()).digest()!=hashlib.sha256(target.read_bytes()).digest():
        raise SystemExit('Review copy checksum mismatch')
preservation={'privateArchive':str(DEST),'reviewSha256':comparison['summary']['reviewFileSha256'],
              'packetCases':len(json.loads((PACKET/'index.json').read_text())),
              'mode':'0700','independentGoldLabelsNotInvented':True}
(OUT/'preservation.json').write_text(json.dumps(preservation,indent=2)+'\n')
(DEST/'preservation.json').write_text(json.dumps(preservation,indent=2)+'\n')
print(json.dumps(preservation))
