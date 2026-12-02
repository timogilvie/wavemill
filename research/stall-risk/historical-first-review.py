"""Record the first agent review; deliberately leaves independent review blank."""
import csv
import json
import pathlib
from datetime import datetime, timezone

BASE = pathlib.Path(__file__).resolve().parent
OUT = BASE/'historical-recovery'
m=json.loads((OUT/'manifest.json').read_text())
raw=pathlib.Path(m['rawRoot'])
dossiers=json.loads((raw/'review-dossiers.json').read_text())
reasons={
 'HOK-3325':'Operator explicitly completed implementation/CI, recovered review and published handoff; absent explicit Ready prevents a certified episode boundary.',
 'HOK-3422':'Operator supplied missing journey and repaired fake CI; recovery narratives exist but exact episode/Ready linkage needs second review.',
 'HOK-3094':'Operator revived an aborted arm and supplied completion marker for preserved agent work; no coding stream recovered for the call-20 test.',
 'HOK-3403':'Two explicit requests to resume stalled verification and a corrective scope repair precede explicit Ready; only cwd/time transcript candidate available.',
 'HOK-2889_c':'Operator wrote missing scope baseline, relaunched review and discarded a fabricated review basis; sibling/run lineage still needs verification.',
 'HOK-3358':'Explicit publication/review recovery precedes Ready; distinguish corrective actions from later PR-description editing in adjudication.',
 'HOK-3255':'Operator recovered native edits and corrected retry/test/guard implementation; run lineage and actual endpoint still unresolved.',
 'HOK-2918':'Operator changed a falsely blocked review verdict to release the gate before explicit Ready; no eligible coding transcript recovered.',
 'HOK-3423':'Operator resolved integration conflicts and repaired adapter/journey validation; no explicit Ready endpoint in frozen evidence.',
 'HOK-3424':'Operator repaired completed coder handoff schema; no explicit Ready endpoint in frozen evidence.'}
reviews=[]
for d in dossiers:
 label='positive-provisional' if d['task'] in reasons else 'unknown'
 reason=reasons.get(d['task'])
 if reason is None:
  if not d['firstCodingLaunch']: reason='No trustworthy coding launch boundary in recovered evidence; planned-approval or eval metadata cannot supply one.'
  elif not d['exactOrPreviousCall20']: reason='No launch-anchored call-20 stream from a recorded session reference; endpoint/eval evidence alone cannot certify autonomous success.'
  elif not d['explicitReady']: reason='Coding stream exists, but no explicit Ready endpoint; an approval, merge or publication proxy is insufficient.'
  else: reason='Stream and endpoint are candidates; completeness of rescue coverage and run/attempt linkage are unverified, so absence of a rescue record is not a negative label.'
 reviews.append({'repo':d['repo'],'task':d['task'],'reviewer1':'Codex first evidence review',
  'reviewer1Label':label,'reviewer1Reason':reason,'reviewer2Label':None,'adjudicatedGoldLabel':None})
with (OUT/'label-review.csv').open('w') as f:
 w=csv.writer(f);w.writerow(['repo','task','original_stratum','coding_launch','explicit_ready',
   'recovered_call20','cwd_candidate_call20','reviewer1_label','reviewer1_reason',
   'reviewer2_label','reviewer2_reason','adjudicated_gold_label'])
 for d,r in zip(dossiers,reviews):w.writerow([d['repo'],d['task'],d['originalStratum'],d['firstCodingLaunch'],
   d['explicitReady'][0]['at'] if d['explicitReady'] else '',d['exactOrPreviousCall20'],
   d['cwdCodingWindowCall20'],r['reviewer1Label'],r['reviewer1Reason'],'','',''])
(OUT/'first-review.json').write_text(json.dumps({'reviewedAt':datetime.now(timezone.utc).isoformat(),
 'reviewType':'First agent evidence review, not independent agreement or gold adjudication',
 'cases':reviews},indent=2)+'\n')
print(json.dumps({'reviewed':len(reviews),'provisionalPositives':sum(r['reviewer1Label']=='positive-provisional' for r in reviews),
 'unknown':sum(r['reviewer1Label']=='unknown' for r in reviews),'goldLabels':0}))
