"""Recover rotated eval metadata separately from the unchanged primary cohort."""
import collections
import hashlib
import json
import os
import pathlib
from inventory import objects

BASE=pathlib.Path(__file__).resolve().parent
OUT=BASE/'historical-recovery'
RAW=pathlib.Path('/private/tmp/hok3477-backup-supplement')
if RAW.exists():raise SystemExit('Refusing to overwrite frozen backup supplement')
RAW.mkdir(mode=0o700,exist_ok=True)
(RAW/'blobs').mkdir(exist_ok=True)
old=json.loads((BASE/'extraction-v2/manifest.json').read_text())
ids=set()
for repo in old['repositories']:
 p=pathlib.Path(old['snapshotRoot'])/repo['snapshot']/'evals.jsonl'
 if p.exists():ids.update(r.get('id') for r in objects(p.read_text()))
inventory=json.loads((OUT/'backup-inventory.json').read_text())
sources=[]; versions=collections.defaultdict(list)
for s in inventory:
 p=pathlib.Path(s['source']);data=p.read_bytes();sha=hashlib.sha256(data).hexdigest()
 if sha!=s['sha256']:raise SystemExit('Backup changed during capture')
 dest=RAW/'blobs'/sha;dest.write_bytes(data);dest.chmod(0o600)
 sources.append({**s,'blob':'blobs/'+sha})
 for r in objects(data.decode()):
  if isinstance(r,dict) and r.get('id') and r['id'] not in ids:
   versions[r['id']].append({'record':r,'source':s['source'],'sha256':sha})

cwd_tasks=collections.defaultdict(set)
new_keys=set()
for evs in versions.values():
 for e in evs:
  r=e['record']; task=r.get('issueId')
  if not task:continue
  new_keys.add(task)
  # Explicit saved artifact provenance, not a guessed slug from the issue title.
  vals=[]
  def walk(v):
   if isinstance(v,dict):
    for k,x in v.items():
     if k in ['artifactPath','featureDir','worktree','worktreePath','cwd'] and isinstance(x,str):vals.append(x)
     elif isinstance(x,(dict,list)):walk(x)
   elif isinstance(v,list):
    for x in v:walk(x)
  walk(r)
  for value in vals:
   if value.startswith('worktrees/'):
    value=str(pathlib.Path(e['source']).parents[2]/value)
   if '/worktrees/' in value and '/features/' in value:
    cwd_tasks[value.split('/features/')[0]].add(task)
   elif '/worktrees/' in value and '/bugs/' in value:
    cwd_tasks[value.split('/bugs/')[0]].add(task)

roots=[pathlib.Path.home()/'.claude/projects',pathlib.Path.home()/'.codex/sessions',
 pathlib.Path.home()/'.codex/archived_sessions']
matched=[];scanned=0
for root in roots:
 for directory,dirs,names in os.walk(root):
  for name in names:
   if not name.endswith('.jsonl'):continue
   p=pathlib.Path(directory)/name;scanned+=1;cwd=None
   try:
    with p.open(errors='replace') as f:
     for _ in range(12):
      line=f.readline(262144)
      if not line:break
      try:r=json.loads(line)
      except ValueError:continue
      r=r.get('payload',{}) if r.get('type')=='session_meta' else r
      cwd=cwd or r.get('cwd') or r.get('worktreePath')
   except OSError:continue
   if cwd not in cwd_tasks:continue
   data=p.read_bytes();sha=hashlib.sha256(data).hexdigest();dest=RAW/'blobs'/sha
   dest.write_bytes(data);dest.chmod(0o600)
   matched.append({'source':str(p),'cwd':cwd,'taskCandidates':sorted(cwd_tasks[cwd]),'sha256':sha,'blob':'blobs/'+sha})

(RAW/'row-versions.json').write_text(json.dumps(dict(versions),indent=2)+'\n')
manifest={'rawRoot':str(RAW),'sources':sources,'matchedTranscripts':matched,
 'note':'Separate recovery population from rotated backups; all row versions retained. No eval flags promoted to gold labels.'}
(OUT/'backup-manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
summary={'backupFiles':len(sources),'newUniqueEvalIds':len(versions),'newDistinctIssueIds':len(new_keys),
 'idsWithNumericCostInAnyVersion':sum(any(isinstance(e['record'].get('workflowCost'),(int,float)) for e in es) for es in versions.values()),
 'idsWithDifferentRecordVersions':sum(len({hashlib.sha256(json.dumps(e['record'],sort_keys=True).encode()).hexdigest() for e in es})>1 for es in versions.values()),
 'explicitRecordedWorktreePaths':len(cwd_tasks),'transcriptHeadersSearched':scanned,
 'matchedTranscriptFiles':len(matched),'tasksWithCwdCandidateTranscript':len({t for x in matched for t in x['taskCandidates']}),
 'sourceDateRange':['2026-02-16','2026-06-08'],'goldLabels':0,'primaryCohortUnchanged':True}
(OUT/'backup-summary.json').write_text(json.dumps(summary,indent=2)+'\n');print(json.dumps(summary,indent=2))
