"""Build a reviewer packet from frozen facts, excluding prior labels/strata/scores.

Private narratives remain in /private/tmp; public research output holds only
hashes and case references. This does not label or adjudicate any case.
"""
import hashlib
import json
import pathlib
from datetime import datetime, timezone
from inventory import objects

BASE=pathlib.Path(__file__).resolve().parent
OUT=BASE/'historical-recovery/label-validation'
PRIVATE=pathlib.Path('/private/tmp/hok3477-blind-review-20261113')
OUT.mkdir(exist_ok=True);PRIVATE.mkdir(mode=0o700,exist_ok=True)
m=json.loads((BASE/'historical-recovery/manifest.json').read_text())
raw=pathlib.Path(m['rawRoot'])
sample=json.loads((BASE/'extraction-v2/label-audit-packet.json').read_text())
cohort={(r['repo'],r['task']):r for r in json.loads((BASE/'historical-recovery/cohort.json').read_text())}
source_by_sha={r['sha256']:r for r in m['sources']}
all_sources=m['sources'][:]
compressed=json.loads((BASE/'historical-recovery/compressed-manifest.json').read_text())
for r in compressed['files']:
 source_by_sha.setdefault(r['sha256'],{**r,'absoluteBlob':str(pathlib.Path(compressed['rawRoot'])/r['blob'])})

def source_path(s):return pathlib.Path(s.get('absoluteBlob',str(raw/s['blob'])))
def read(s):return source_path(s).read_text(errors='replace')

def facts(record):
 # Preserve execution facts, excluding intended/executed model identities and
 # judge/eval scores so review cannot be influenced by a model's reputation.
 if isinstance(record,list):return [facts(x) for x in record]
 if not isinstance(record,dict):return record
 excluded={'model','intendedModel','executedModel','executionEvidence','rationale',
    'score','scoreBand','judgeModel','judgeProvider','modelId','originalStratum',
    'goldLabel','reviewer1Label','reviewer2Label','adjudicatedGoldLabel'}
 return {k:facts(v) for k,v in record.items() if k not in excluded}

index=[]
for entry in sorted(sample,key=lambda r:hashlib.sha256(('review2:'+r['repo']+':'+r['task']).encode()).hexdigest()):
 key=(entry['repo'],entry['task']);r=cohort[key]
 case_id=hashlib.sha256((key[0]+':'+key[1]).encode()).hexdigest()[:12]
 artifacts=[];seen=set();terminal=None
 for ref in r['evidenceSources']:
  s=source_by_sha[ref['sha256']]
  if s['sha256'] in seen:continue
  seen.add(s['sha256'])
  try:records=list(objects(read(s)))
  except (ValueError,OSError):continue
  if ref['name']=='terminal-record.json' and records:terminal=records[0]
  if ref['name']=='trace.jsonl':
   records=[x for x in records if isinstance(x,dict) and x.get('event') in
    ['task_launched','phase_started','phase_completed','remediation_started','remediation_completed','check_failed','check_passed']]
  artifacts.append({'name':ref['name'],'sha256':s['sha256'],'source':s['source'],'records':facts(records)})
 # Include preserved non-outcome facts not represented by the coarse cohort
 # inventory: launch ownership, terminal history and dirty-tree recovery.
 names={'.session-ownership.jsonl','.terminal-history.jsonl','.operator-events.jsonl',
   '.coding-uncommitted-output.resolved.jsonl','.review-result.json','.planning-result.json','.ready-result.json'}
 for s in all_sources:
  original=s.get('originalSource',s['source']);parts=pathlib.Path(original).parts
  name=parts[-1]
  if name not in names or s['sha256'] in seen:continue
  # Nested native-sessions can contain copied JSONL references from tests or
  # other sessions. Only the direct archive basename is task authority.
  exact_archive=any(parts[i]=='artifacts' and i+2==len(parts)-1 and parts[i+1]==key[1] for i in range(len(parts))) and key[0] in parts
  readiness='/hok3474-readiness-20261112/runs/'+key[1]+'/' in original
  live=bool(terminal and terminal.get('worktree') and original.startswith(terminal['worktree']+'/'))
  if not (exact_archive or readiness or live):continue
  try:records=list(objects(read(s)))
  except (ValueError,OSError):continue
  seen.add(s['sha256']);artifacts.append({'name':name,'sha256':s['sha256'],'source':s['source'],'records':facts(records)})
 streams=[]
 for stream in r['streams']:
  s=source_by_sha.get(stream['sha256'])
  if not s:continue
  # Store facts, not prior classifier judgments. Raw path is supplied for an
  # independent reviewer to resolve ambiguity in the extraction.
  user_messages=[];session_headers=[];first=None;last=None;types={}
  for line in source_path(s).open(errors='replace'):
   try:x=json.loads(line)
   except ValueError:continue
   if not isinstance(x,dict):continue
   typ=x.get('type');types[typ]=types.get(typ,0)+1
   at=x.get('timestamp');first=first or at;last=at or last
   p=x.get('payload',{});msg=x.get('message',{})
   if not isinstance(p,dict):p={}
   if not isinstance(msg,dict):msg={}
   if typ in ['session_meta','session_started']:
    session_headers.append(facts(x))
   content=None
   if typ=='user':content=msg.get('content')
   elif typ=='response_item' and p.get('type')=='message' and p.get('role')=='user':content=p.get('content')
   elif typ=='event_msg' and p.get('type')=='user_message':content=p.get('message')
   if content is not None:
    if isinstance(content,list):content='\n'.join(b.get('text','') for b in content if isinstance(b,dict))
    if not isinstance(content,str) or not content.strip():continue
    user_messages.append({'at':at,'content':content,
      'isMeta':x.get('isMeta'),'isCompactSummary':x.get('isCompactSummary'),
      'origin':x.get('origin'),'promptSource':x.get('promptSource'),'entrypoint':x.get('entrypoint'),
      'provenance':x.get('provenance')})
  streams.append({'sha256':stream['sha256'],'rawPath':str(source_path(s)),
   'joinMethod':stream['method'],'toolCalls':stream['toolCalls'],'call20At':stream['call20At'],
   'firstAt':first,'lastAt':last,'types':types,'headers':session_headers,'userMessages':user_messages})
 case={'caseId':case_id,'repo':key[0],'task':key[1],
   'frozenObservationCutoff':'2026-11-12T16:45:57.724639+00:00',
   'recordedCodingLaunchCandidate':r['firstCodingLaunch'],'explicitReadyEvidence':r['explicitReady'],
   'artifacts':artifacts,'streams':streams,
   'cautions':['Task-level aggregates can span retries/runs; verify each join.',
      'No transcript or call 20 is not automatically an unknown OUTCOME; scoring eligibility is separate.',
      'No rescue record is not proof of autonomous success.',
      'A rescue is itself a positive endpoint; a later Ready timestamp is not required for that positive.',
      'Sibling-won retirement/discretionary cancellation are censored; failure-driven terminal abandonment can be positive.',
      'Do not use events after the observation cutoff; reject stale rows preceding this coding launch.',
      'Direct archive basenames are task authority; nested native-sessions copies are not stage/terminal records.']}
 dest=PRIVATE/(case_id+'.json');dest.write_text(json.dumps(case,indent=2)+'\n');dest.chmod(0o600)
 index.append({'caseId':case_id,'repo':key[0],'task':key[1],'packet':str(dest),
   'sha256':hashlib.sha256(dest.read_bytes()).hexdigest(),'artifacts':len(artifacts),'streams':len(streams)})
instructions='''Review only this packet and the supplied rubric; do not read prior reviews,
strata, first-review.json, Linear descriptions, historical reports or cohort labels.
No model scores or prior labels have been intentionally supplied. Task IDs/source
paths remain to permit evidence citations. Raw tool transcripts can contain
quoted task descriptions or evaluation references; do not use those as labels.

Target: an autonomous episode from approved coding launch until first valid
Ready completion, unplanned rescue, unsuccessful terminal recovery exhaustion,
or planned handoff. Automatic retries stay inside; human rescue ends an episode.
Positive: explicit corrective human rescue before agreed endpoint, or evidence
of failed/exhausted automation causing terminal abandonment/replacement. Later
assisted success stays positive. Record harness/model/provider cause separately.
Negative: sufficient covered evidence establishes automated completion to the
declared endpoint without rescue. Merge/absence of rescue flag alone is invalid.
Censored/unknown: missing boundaries or coverage, ongoing, unclear actor,
discretionary cancellation or sibling-won retirement. For an invalid challenge,
distinguish experimental exclusion from failure-driven operational abandonment;
flag ambiguity rather than adding a new exclusion to the frozen rubric.
Planned approvals/authorization are not rescue, but corrective work during an
approval is rescue. A rescue endpoint does not need a later Ready record.

For each of the 40 cases produce: outcome positive/negative/unknown/censored;
reason; episode start/end and their source hashes/event timestamps; any conflicting
boundary/actor evidence; scoring eligibility separately (yes/no/unknown), including
whether the first 20 tools fall before the endpoint in the same episode. Never
invent an episode or retry link from task identity alone. If multiple episodes
cannot be separated, say so. Distinguish direct facts from inferred joins.
Do not adjudicate prior reviewer disagreements. Output JSON plus brief findings.
'''
(PRIVATE/'INSTRUCTIONS.txt').write_text(instructions)
(PRIVATE/'index.json').write_text(json.dumps(index,indent=2)+'\n')
(OUT/'packet-manifest.json').write_text(json.dumps({'createdAt':datetime.now(timezone.utc).isoformat(),
 'privatePacket':str(PRIVATE),'priorLabelsAndStrataOmitted':True,'modelScoresOmitted':True,
 'cases':index},indent=2)+'\n')
print(json.dumps({'privatePacket':str(PRIVATE),'cases':len(index),'artifacts':sum(r['artifacts'] for r in index),'streams':sum(r['streams'] for r in index)}))
