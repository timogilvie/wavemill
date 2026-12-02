"""Same-agent verification of all 40 cases; NOT an independent second review."""
import collections
import hashlib
import json
import pathlib
from datetime import datetime, timezone
from cohort import timestamp, iso

BASE=pathlib.Path(__file__).resolve().parent
OUT=BASE/'historical-recovery/label-validation'
PACKET=pathlib.Path('/private/tmp/hok3477-blind-review-20261113')
first=json.loads((BASE/'historical-recovery/first-review.json').read_text())
first_by_key={(r['repo'],r['task']):r for r in first['cases']}
positive={
 'HOK-3325':'Explicit operator implementation/CI/review and handoff recovery before the recorded Ready-complete event.',
 'HOK-3422':'Explicit operator supplied a missing regression journey and corrected failed validation; maintain endpoint/attempt uncertainty until independent review.',
 'HOK-3094':'Coding failed and arm was aborted, followed by explicit operator revival; outcome does not require a call-20 transcript.',
 'HOK-3403':'Explicit requests to resume stalled verification precede the task Ready event; timestamped transcript join remains reconstructed.',
 'HOK-2889_c':'Explicit operator repaired the review baseline and relaunched/re-performed review; this is corrective work, not routine approval.',
 'HOK-3358':'Explicit operator publication and review repairs precede Ready; later description edits are not the first rescue.',
 'HOK-3255':'Explicit operator recovered implementation edits and repaired retry/test behavior; exact run/attempt joins still need confirmation.',
 'HOK-2918':'Explicit operator changed an otherwise blocked review verdict before Ready; missing tool history affects scoring eligibility separately.',
 'HOK-3423':'Explicit corrective conflict/adapter/journey work rather than routine authorization; confirm first intervention and episode joins.',
 'HOK-3424':'Explicit operator repaired a malformed coding handoff, enabling continued workflow; confirm no earlier agreed endpoint.',
 'HOK-3454':'Recorded dirty-handoff recovery follows exhausted automatic relaunch and precedes review; actor and recovery interval need adjudication.',
 'HOK-3339_c':'Explicit failed coding stage and terminal arm abandonment after dirty-handoff retry exhaustion; human rescue is not required for this positive subtype.'}
decisions=[]
for entry in json.loads((PACKET/'index.json').read_text()):
 c=json.loads(pathlib.Path(entry['packet']).read_text());key=(c['repo'],c['task'])
 start=timestamp(c['recordedCodingLaunchCandidate']);cutoff=timestamp(c['frozenObservationCutoff'])
 artifact_facts=[];endpoints=[];conflicts=[]
 for a in c['artifacts']:
  for item in a['records']:
   for r in item if isinstance(item,list) else [item]:
    if not isinstance(r,dict):continue
    name=a['name'];event=None;at=None
    if name=='.operator-intervention.json':event='operator-recovery';at=timestamp(r.get('occurredAt'))
    if name=='.challenge-aborted.json':event='terminal-abandonment';at=timestamp(r.get('abortedAt'))
    if name=='.coding-uncommitted-output.resolved.jsonl':event='dirty-handoff-resolution';at=timestamp(r.get('resolvedAt'))
    if name=='.ready-result.json' and r.get('status')=='completed':event='ready-result';at=timestamp(r.get('finishedAt'))
    if name=='.terminal-history.jsonl' and r.get('payload',{}).get('event')=='ready_complete':event='ready-complete-hook';at=timestamp(r['payload'].get('timestamp'))
    if name=='trace.jsonl' and r.get('phase')=='ready' and r.get('event')=='phase_completed' and r.get('status')=='ok':
     event='ready-phase-completed';at=timestamp(r.get('timestamp'))
     if c['task'].endswith('_c') and not str(r.get('slug','')).endswith('-challenger'):
      conflicts.append({'reason':'Challenger archive trace names a primary-shaped slug; Ready event cannot be assigned to the arm from folder location alone.',
       'sourceSha256':a['sha256'],'traceIssueId':r.get('issueId'),'traceId':r.get('traceId')})
    if event and at is not None:
     fact={'event':event,'at':iso(at),'sourceSha256':a['sha256'],'source':a['source']}
     if start is not None and at<start:conflicts.append({'reason':'Event precedes coding launch; excluded as stale',**fact})
     elif at>cutoff:conflicts.append({'reason':'Event is later than frozen observation cutoff; excluded',**fact})
     else:
      artifact_facts.append(fact)
      if event.startswith('ready'):endpoints.append(fact)
 if c['task'] in positive:
  label='positive-candidate';reason=positive[c['task']]
 elif c['task']=='HOK-3093_c':
  label='unknown';reason='Invalid challenge retirement and a primary-shaped copied trace give conflicting endpoint/arm evidence; no autonomous-success label. Requires rubric/identity adjudication.'
 elif start is None:
  label='unknown';reason='No directly linked coding launch or episode boundary in this frozen packet.'
 elif not endpoints:
  label='unknown';reason='Episode end and/or complete rescue coverage unavailable; code completion and merge alone are insufficient.'
 else:
  label='unknown';reason='An endpoint candidate exists, but full episode identity and actor/intervention coverage are not established; do not infer a negative from absent rescue artifacts.'
 checkpoints=[s for s in c['streams'] if s['joinMethod']!='cwd-only-candidate' and timestamp(s['call20At']) is not None]
 negative_confidence='not-certified'
 # This is a candidate eligibility screen, never a final run/attempt assignment.
 rescues=[r for r in artifact_facts if r['event'] in ['operator-recovery','dirty-handoff-resolution','terminal-abandonment']]
 stop=min((timestamp(r['at']) for r in rescues),default=None)
 if stop is None:stop=min((timestamp(r['at']) for r in endpoints),default=None)
 before=[s for s in checkpoints if start is not None and timestamp(s['call20At'])>=start and (stop is None or timestamp(s['call20At'])<stop)]
 decisions.append({'caseId':c['caseId'],'repo':key[0],'task':key[1],
  'verificationLabel':label,'reason':reason,'codingLaunchCandidate':c['recordedCodingLaunchCandidate'],
  'outcomeFacts':artifact_facts,'conflicts':conflicts,
  'scoringEligibility':'candidate-requires-attempt-join' if before else 'unestablished',
  'candidateCall20Sources':[s['sha256'] for s in before],
  'firstReviewLabel':first_by_key[key]['reviewer1Label'],
  'independentReviewLabel':None,'adjudicatedGoldLabel':None})
result={'reviewedAt':datetime.now(timezone.utc).isoformat(),
 'reviewType':'Same-agent boundary/evidence verification; first labels were visible. Not an independent agreement sample.',
 'sampleUnchanged':len(decisions)==40 and {(r['repo'],r['task']) for r in decisions}==set(first_by_key),
 'labels':dict(collections.Counter(r['verificationLabel'] for r in decisions)),
 'independentReviewCompleted':False,'independentAgreement':None,'goldLabels':0,'cases':decisions}
(OUT/'boundary-verification.json').write_text(json.dumps(result,indent=2)+'\n')
print(json.dumps({k:v for k,v in result.items() if k!='cases'},indent=2))
