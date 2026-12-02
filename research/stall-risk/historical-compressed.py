"""Recover compressed Codex evidence; keep compressed and decoded byte hashes."""
import collections
import hashlib
import io
import json
import pathlib
import zstandard
from inventory import objects

BASE=pathlib.Path(__file__).resolve().parent
OUT=BASE/'historical-recovery'
RAW=pathlib.Path('/private/tmp/hok3477-compressed-supplement')
RAW.mkdir(mode=0o700,exist_ok=True);(RAW/'blobs').mkdir(exist_ok=True)
old=json.loads((BASE/'extraction-v2/manifest.json').read_text())
canonical=json.loads((BASE/'extraction-v2/canonical-audit.json').read_text())
cwds=collections.defaultdict(set);refs=collections.defaultdict(set)
for repo in canonical:
 rn=pathlib.Path(repo['repo']).name
 for t in repo['tasks']:
  key=(rn,t['name'])
  for r in (t.get('ownership') or {}).get('rows',[]):
   if r.get('cwd'):cwds[r['cwd']].add(key)
   if r.get('kind')=='coding' or r.get('stage')=='coding':refs[r['sessionRef']].add(key)
 p=pathlib.Path(old['snapshotRoot'])/rn/'evals.jsonl'
 if p.exists():
  for r in objects(p.read_text()):
   for ec in r.get('executionEconomics',[]) or []:
    for s in ec.get('sessions',[]):
     if (s.get('stageRole') or {}).get('value')=='coding':refs[s['sessionId']].add((rn,r.get('issueId')))
for s in old['sources']:
 parts=pathlib.Path(s['snapshot']).parts
 if len(parts)==4 and parts[1]=='artifacts' and parts[-1]=='terminal-record.json':
  r=json.loads((pathlib.Path(old['snapshotRoot'])/s['snapshot']).read_text())
  if r.get('worktree'):cwds[r['worktree']].add((parts[0],parts[2]))

backup=pathlib.Path('/private/tmp/hok3477-backup-supplement/row-versions.json')
bcwds=collections.defaultdict(set)
if backup.exists():
 for es in json.loads(backup.read_text()).values():
  for e in es:
   r=e['record'];task=r.get('issueId')
   if not task:continue
   def walk(v):
    if isinstance(v,dict):
     for k,x in v.items():
      if k in ['artifactPath','featureDir','worktree','worktreePath','cwd'] and isinstance(x,str):
       value=x
       if value.startswith('worktrees/'):value=str(pathlib.Path(e['source']).parents[2]/value)
       for kind in ['/features/','/bugs/']:
        if '/worktrees/' in value and kind in value:bcwds[value.split(kind)[0]].add(task)
      elif isinstance(x,(dict,list)):walk(x)
    elif isinstance(v,list):
     for x in v:walk(x)
   walk(r)

index=[];errors=[];scanned=0;count=0
for root in [pathlib.Path.home()/'.codex/sessions',pathlib.Path.home()/'.codex/archived_sessions']:
 for p in sorted(root.rglob('*.jsonl.zst')):
  scanned+=1
  try:
   with p.open('rb') as f:
    with zstandard.ZstdDecompressor().stream_reader(f) as decoder:
     with io.TextIOWrapper(decoder,errors='replace') as text:
      first=[text.readline(262144) for _ in range(3)]
   cwd=None;sid=None;at=None
   for line in first:
    try:r=json.loads(line)
    except ValueError:continue
    if r.get('type')=='session_meta':
     meta=r.get('payload',{});cwd=meta.get('cwd');sid=meta.get('id');at=r.get('timestamp');break
   if not sid:
    # Older rollouts can start with the session metadata itself.
    for line in first:
     try:r=json.loads(line)
     except ValueError:continue
     if r.get('cwd') and r.get('id'):cwd=r['cwd'];sid=r['id'];at=r.get('timestamp');break
   exact=refs.get(sid,set());candidates=cwds.get(cwd,set());older=bcwds.get(cwd,set())
   if not exact and not candidates and not older:continue
   data=p.read_bytes();compressed_sha=hashlib.sha256(data).hexdigest()
   with p.open('rb') as f:
    with zstandard.ZstdDecompressor().stream_reader(f) as decoder:decoded=decoder.read()
   sha=hashlib.sha256(decoded).hexdigest()
   for value,content in [(compressed_sha,data),(sha,decoded)]:
    target=RAW/'blobs'/value
    if not target.exists():target.write_bytes(content);target.chmod(0o600)
   joins=[{'repo':key[0],'task':key[1],
     'method':'exact-session-reference' if key in exact else 'cwd-only-candidate',
     'foreignFixtureCwd':bool(cwd and ('/tmp.' in cwd or '/fixtures/' in cwd)),
     'ambiguousTaskJoin':len(exact if key in exact else candidates)!=1}
     for key in sorted(exact|candidates)]
   index.append({'source':str(p),'sha256':sha,'blob':'blobs/'+sha,'compressedSha256':compressed_sha,
     'compressedBlob':'blobs/'+compressed_sha,'cwd':cwd,'headerAt':at,'origin':'codex-compressed',
     'sessionRef':sid,'joins':joins,'backupTaskCandidates':sorted(older)})
   count+=1
  except (OSError,ValueError,zstandard.ZstdError) as e:errors.append({'source':str(p),'error':str(e)})
  if scanned%500==0:print('Compressed headers',scanned,'matched',count,flush=True)
manifest={'rawRoot':str(RAW),'capturedFor':'HOK-3477 retrospective coding evidence',
 'files':index,'headersSearched':scanned,'errors':errors}
(OUT/'compressed-manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
print(json.dumps({'headersSearched':scanned,'matchedFiles':len(index),
 'primaryTaskCandidates':len({(j['repo'],j['task']) for x in index for j in x['joins']}),
 'backupTaskCandidates':len({t for x in index for t in x['backupTaskCandidates']}),'errors':len(errors)}),flush=True)
