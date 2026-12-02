"""Verify and preserve supplements, replay analysis, and write final HOK-3477 report.

Writes only the task's already-created private evidence directory and local
research output. Requires permission outside the workspace. No deletions.
"""
import collections
import hashlib
import json
import pathlib
import shutil
import subprocess
import sys

BASE=pathlib.Path(__file__).resolve().parent
OUT=BASE/'historical-recovery'
m=json.loads((OUT/'manifest.json').read_text())
durable=pathlib.Path(m['rawRoot'])
expected=pathlib.Path.home()/'.local/share/wavemill/research/hok3477-historical-recovery'
if durable!=expected:raise SystemExit('Expected verified private evidence root')
for filename,folder in [('backup-manifest.json','backups'),('compressed-manifest.json','compressed')]:
 p=OUT/filename;supp=json.loads(p.read_text());source=pathlib.Path(supp['rawRoot']);dest=durable/folder
 if dest.exists():raise SystemExit('Refusing to overwrite supplement '+folder)
 shutil.copytree(source,dest);dest.chmod(0o700)
 for x in dest.rglob('*'):x.chmod(0o700 if x.is_dir() else 0o600)
 entries=supp.get('sources',[])+supp.get('matchedTranscripts',[])+supp.get('files',[])
 verified=set()
 for x in entries:
  for field,sha_field in [('blob','sha256'),('compressedBlob','compressedSha256')]:
   if field in x and x[sha_field] not in verified:
    if hashlib.sha256((dest/x[field]).read_bytes()).hexdigest()!=x[sha_field]:raise SystemExit('Supplement hash mismatch')
    verified.add(x[sha_field])
 supp['originalTemporaryRawRoot']=str(source);supp['rawRoot']=str(dest)
 supp['verifiedUniqueBlobs']=len(verified)
 p.write_text(json.dumps(supp,indent=2)+'\n')

subprocess.run([sys.executable,str(BASE/'historical-review.py')],check=True)
subprocess.run([sys.executable,str(BASE/'historical-first-review.py')],check=True)
s=json.loads((OUT/'summary.json').read_text())
bs=json.loads((OUT/'backup-summary.json').read_text())
cm=json.loads((OUT/'compressed-manifest.json').read_text())
refs=json.loads((OUT/'reference-search.json').read_text())
resolved={(r['repo'],r['task'],r['sessionRef']) for r in refs if r['matches']}
for x in cm['files']:
 for j in x['joins']:
  if j['method']=='exact-session-reference' and not j['ambiguousTaskJoin'] and not j['foreignFixtureCwd']:
   resolved.add((j['repo'],j['task'],x['sessionRef']))
resolved_counts={'all':len(resolved),'native':sum(k[2].startswith('wavemill-') for k in resolved)}
resolved_counts['cli']=resolved_counts['all']-resolved_counts['native']

# Backup transcripts lack explicit run/stage boundaries: count tool-bearing
# candidates separately, never as new supervised episodes.
backup_tools=collections.defaultdict(int)
for x in cm['files']:
 if not x['backupTaskCandidates']:continue
 seen=set();count=0
 with (pathlib.Path(cm['rawRoot'])/x['blob']).open() as f:
  for line in f:
   try:r=json.loads(line)
   except ValueError:continue
   p=r.get('payload',{})
   if r.get('type')=='response_item' and p.get('type') in ['function_call','custom_tool_call']:
    call=p.get('call_id') or p.get('id')
    if call and call in seen:continue
    if call:seen.add(call)
    count+=1
 for task in x['backupTaskCandidates']:backup_tools[task]=max(backup_tools[task],count)
bs['compressedCwdTranscriptTaskCandidates']=len(backup_tools)
bs['backupTaskCandidatesWith20CallsSomewhere']=sum(n>=20 for n in backup_tools.values())
bs['noLaunchOrOutcomeCertification']=True
(OUT/'backup-summary.json').write_text(json.dumps(bs,indent=2)+'\n')

report=f'''HOK-3477 — Historical recovery results, 2026-11-12

Finding: substantial old data is recoverable. The prior extractor skipped
compressed Codex rollouts AND rotated eval backups. This improves the evidence
base, but does not yet establish a labeled cohort for the preregistered test.
No model fit, held-out score, lift result or savings claim.

PRIMARY COHORT (unchanged frozen population)
1,224 task/arm keys; original evidence cutoff {s['cutoff']}.
Later captures are versioned in manifests; metrics exclude later tool/Ready
timestamps. Task/arm keys, transcript files and eval rows are NOT episodes.

Coding evidence, compared with extraction-v2:
  Retained exact-reference/previous coding-stream keys: 177 -> {s['tasksWithPreviousOrExactCodingStreams']}.
  Launch-anchored call-20 keys, same conservative rule: 124 -> {s['tasksWithPreviousOrExactCall20']}.
  Explicit Ready + launch-anchored call-20 candidates: 39 -> {s['explicitReadyAndPreviousOrExactCall20']}.
  Additional cwd/time coding-window candidates: {s['additionalCwdCandidateCodingWindows']}.
    Of these, {s['additionalTriangulatedCodingWindows']} also have the exact matching task launch prompt.
  Do not confuse the launch-anchored count with v2's 145 keys having 20 calls
  anywhere; the latter is a weaker metric. Retries/siblings stay grouped.

Compressed recovery searched {cm['headersSearched']} .jsonl.zst headers without errors;
recovered {len(cm['files'])} matching compressed/decoded file pairs, associated with 124
primary task candidates and 57 older backup task candidates. Those counts overlap
within each population; they are not distinct coding runs. Both compressed and
decoded bytes are preserved with SHA-256 hashes. Provider/CLI/native ownership
is not inferred from cwd alone, and weak joins are not used to recompute costs.
Resolved recorded reference pairs: {resolved_counts['all']}/388 ({resolved_counts['cli']} CLI + {resolved_counts['native']} native).
Earlier v2's 83 count was CLI discovery; the native count is a distinct category.

ROTATED BACKUPS (separate expansion candidate population)
Inspected/preserved 10 backup or aggregate files across configured repositories.
Recovered {bs['newUniqueEvalIds']} eval IDs absent from the primary source files, spanning
{bs['newDistinctIssueIds']} issue IDs; {bs['idsWithNumericCostInAnyVersion']} IDs have numeric workflow cost in at least one version.
There are {bs['idsWithDifferentRecordVersions']} IDs with differing historical record versions. Preserve all
versions: do not silently choose old outcome labels or sum duplicate aggregates.
New IDs span February 16–June 8, 2026. Backup/cached aggregates are not 642
independent tasks or certified successes/failures.
Explicit relative artifact paths map to {bs['explicitRecordedWorktreePaths']} recorded worktree paths. Compressed
rollouts match {bs['compressedCwdTranscriptTaskCandidates']} older task candidates by those paths; {bs['backupTaskCandidatesWith20CallsSomewhere']} have 20 tools
somewhere. No trustworthy coding-launch/Ready/rescue/attempt boundaries have
been established for these old keys, so they remain outside the primary test.
This is evidence that older data is not all lost, not proof of usable labels.

LABEL REVIEW
Canonical classifyOperatorTouch retained for operator facts. Fifteen primary
task/arm keys have explicit recovery artifacts after coding launch and before
explicit Ready where available; missing endpoints/lineage still need review.
First agent evidence review of the SAME frozen 40 cases: 10 provisional
positives, 30 unknowns, zero certified negatives. See first-review.json and
label-review.csv; full narratives remain in the private review-dossiers.json.
There is no independent second review/adjudication: gold labels remain ZERO.
The >=90% agreement gate is unmet. Missing rescue data is never a negative.
Head publication and merged PR are not Ready labels. HOK-3451 publication
2026-11-11T21:32:22Z precedes true Ready 2026-11-12T00:14:37Z.
Four fixture-cwd ownership rows in HOK-3454 remain excluded; their originating
invocation is unproven. No model/harness/provider fault class was rewritten.

SOURCE RECONCILIATION
Original raw files: 3,819 eval rows; 1,258 numeric workflow costs (1,211 positive).
Canonical issue+PR dedup: 1,185 rows / 1,172 numeric costs, not episode counts.
New backups are a separate provenance-preserving expansion, not an undocumented
change to the frozen population. Repository/cutoff counts and backup versions
are in reconciliation-counts.json and backup-inventory.json.
No original extract/filter manifest establishing 864 runs or 404 eligible retry
decisions was found. Do not select filters to force those counts. Previously
observed 59 transport retries/20 sessions do not establish a stage-retry arm.
Counter snapshots cannot reconstruct pre-decision action/context/policy facts.

FEASIBILITY / NEXT STEP
INCONCLUSIVE: zero certified independent labels; the 200 episodes/40 positives/
15-per-class held-out screens and independent agreement are not established.
The retry 100-decisions/30-tasks screen is also unestablished. Do not train yet.
Review exact/retrospective launch joins and obtain an independent review of the
40-case labels. The recovered backups can be evaluated as a separately frozen
cohort extension; first prove their launch, outcome and human-rescue coverage.
This run does not prove that more new runs are necessary or that historical
data is exhausted. Capture fixes HOK-3475/3476 and existing decision owners
HOK-3277/3342 still matter. Before forecasting collection time, verify ten
consecutive instrumented runs and measure labelable episodes/positives per week.
The stratified sample cannot estimate natural prevalence. Original protocol,
research cap and Dec 2 unrun -> Dismiss rule remain unchanged.

PRESERVATION / LIMITS
Verified private non-synced durable evidence: {durable}
All 3,344 frozen v2 sources preserved; {len(m['sources'])} primary source references and
{len({x['sha256'] for x in m['sources']})} unique primary blobs; supplements are separately manifested.
Owner-only directory access; raw transcripts not put in Dropbox research output
or published. Temporary originals retained, not modified or deleted.
41 initial search roots plus compressed rollouts. Nine absent-directory notices,
no denied evidence roots. No Time Machine/remote backup/deleted-file forensics.
Zero cases are proven permanently lost. Partial records are kept as partial.
No running monitor, production eval, model routing or retry policy was changed.
No paid inference, external dataset import or customer trace upload occurred.

REPRODUCE
Captures: historical-recovery.py; historical-backups.py; historical-compressed.py.
Replay: npx tsx research/stall-risk/historical-touches.ts
        python3 research/stall-risk/historical-review.py
        python3 research/stall-risk/historical-first-review.py
Read-only source replay writes only this task's analysis/evidence files; access
to the private durable output needs the normal filesystem permission.
Do not overwrite frozen snapshots or equate first review with independent gold.
'''
(OUT/'report.txt').write_text(report)
checks={'protocolHashUnchanged':hashlib.sha256((BASE/'protocol.json').read_bytes()).hexdigest()==m['protocolSha256'],
 'primarySourceReferences':len(m['sources']),'primaryBlobsVerified':len({x['sha256'] for x in m['sources']}),
 'backupBlobsVerified':json.loads((OUT/'backup-manifest.json').read_text())['verifiedUniqueBlobs'],
 'compressedBlobsVerified':cm['verifiedUniqueBlobs'],'rawDirectoryMode':oct(durable.stat().st_mode&0o777),
 'resolvedReferencePairs':resolved_counts,'goldLabels':0}
(OUT/'verification.json').write_text(json.dumps(checks,indent=2)+'\n')
shutil.copytree(OUT,durable/'analysis',dirs_exist_ok=True)
print(json.dumps(checks,indent=2))
