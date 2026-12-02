"""Compare the fresh reviewer with both saved passes; never fabricate gold labels."""
import collections
import csv
import hashlib
import json
import pathlib
from datetime import datetime, timezone

BASE=pathlib.Path(__file__).resolve().parent
OUT=BASE/'historical-recovery/label-validation'
REVIEW=pathlib.Path('/private/tmp/hok3477-independent-review-20261113.json')
CLARIFICATION=pathlib.Path('/private/tmp/hok3477-review-clarifications-20261113.json')


def main():
    fresh=json.loads(REVIEW.read_text())
    clarification=json.loads(CLARIFICATION.read_text()) if CLARIFICATION.exists() else None
    clarifications={r['task']:r for r in clarification['cases']} if clarification else {}
    initial=json.loads((BASE/'historical-recovery/first-review.json').read_text())
    verification=json.loads((OUT/'boundary-verification.json').read_text())
    packet=json.loads((OUT/'packet-manifest.json').read_text())
    original={(r['repo'],r['task']):r for r in initial['cases']}
    verified={(r['repo'],r['task']):r for r in verification['cases']}
    fresh_rows=fresh['cases']
    if len(fresh_rows)!=40 or len({(r['repo'],r['task']) for r in fresh_rows})!=40:
        raise SystemExit('Independent review must contain 40 unique cases')
    if {(r['repo'],r['task']) for r in fresh_rows}!=set(original):
        raise SystemExit('Independent review sample differs from frozen sample')
    packet_by_id={r['caseId']:r for r in packet['cases']}
    for r in fresh_rows:
        if r['label'] not in ['positive','negative','unknown','censored']:
            raise SystemExit('Unsupported independent label: '+r['label'])
        if r['caseId'] not in packet_by_id:raise SystemExit('Unknown case ID')
        p=packet_by_id[r['caseId']]
        if (p['repo'],p['task'])!=(r['repo'],r['task']):raise SystemExit('Case ID mismatch')
        if hashlib.sha256(pathlib.Path(p['packet']).read_bytes()).hexdigest()!=p['sha256']:
            raise SystemExit('Reviewer packet changed')
    comparison=[]
    for r in fresh_rows:
        key=(r['repo'],r['task']);a=original[key];b=verified[key]
        a_label='positive' if a['reviewer1Label']=='positive-provisional' else a['reviewer1Label']
        b_label='positive' if b['verificationLabel']=='positive-candidate' else b['verificationLabel']
        followup=clarifications.get(r['task'],{})
        disposition=followup.get('clarifiedDisposition',{})
        working='unknown' if disposition.get('determinateNegativeDefensible') is False else r['label']
        comparison.append({'caseId':r['caseId'],'repo':key[0],'task':key[1],
            'firstPassVerbatim':a['reviewer1Label'],'firstPassComparable':a_label,
            'sameAgentVerification':b_label,'independentLabel':r['label'],
            'changedFromFirstPass':a_label!=r['label'],
            'changedFromVerification':b_label!=r['label'],
            'postReviewWorkingLabel':working,'clarificationDisposition':disposition,
            'adjudicatedGoldLabel':None,'independentReason':r['reason'],
            'independentStartAt':r.get('startAt'),'independentEndAt':r.get('endAt'),
            'scoringEligibility':r.get('scoringEligibility'),'evidence':r.get('evidence',[]),
            'conflicts':r.get('conflicts',[])})
    counts=collections.Counter(r['label'] for r in fresh_rows)
    determinate=[r for r in comparison if r['firstPassComparable'] in ['positive','negative']
        and r['independentLabel'] in ['positive','negative']]
    matrix=collections.Counter((r['firstPassComparable'],r['independentLabel']) for r in comparison)
    summary={'comparedAt':datetime.now(timezone.utc).isoformat(),
        'reviewFileSha256':hashlib.sha256(REVIEW.read_bytes()).hexdigest(),
        'sameFrozenCases':40,'independentCounts':dict(counts),
        'firstPassCounts':dict(collections.Counter(r['firstPassVerbatim'] for r in comparison)),
        'sameAgentVerificationCounts':dict(collections.Counter(r['sameAgentVerification'] for r in comparison)),
        'allCaseFirstPassExactLabelAgreement':sum(not r['changedFromFirstPass'] for r in comparison)/40,
        'allCaseVerificationExactLabelAgreement':sum(not r['changedFromVerification'] for r in comparison)/40,
        'pairwiseDeterminateCases':len(determinate),
        'pairwiseDeterminateAgreement':sum(r['firstPassComparable']==r['independentLabel'] for r in determinate)/len(determinate) if determinate else None,
        'pairwiseDeterminateClasses':sorted({r['firstPassComparable'] for r in determinate}),
        'confusionMatrix':[{'firstPass':a,'independent':b,'count':n} for (a,b),n in sorted(matrix.items())],
        'goldLabels':0,'timAdjudicationPending':True,
        'interpretation':['Initial positives were provisional; no silent promotion to adjudicated gold.',
            'Unknown/censored agreements are not determinate positive/negative validation.',
            'A positive-only determinate subset cannot validate negative-label reliability.',
            'Fresh context gives reviewer independence, not independent human ground truth or population prevalence.',
            'Tim adjudicates disputes under the frozen protocol; no training or gate-margin change.']}
    if clarification:
        summary['clarificationsSha256']=hashlib.sha256(CLARIFICATION.read_bytes()).hexdigest()
        summary['postReviewWorkingCounts']=dict(collections.Counter(r['postReviewWorkingLabel'] for r in comparison))
        summary['postReviewFirstPassAgreement']=sum(r['firstPassComparable']==r['postReviewWorkingLabel'] for r in comparison)/40
        summary['withdrawnNegativeProposals']=[r['task'] for r in comparison if r['independentLabel']=='negative' and r['postReviewWorkingLabel']=='unknown']
        summary['workingOutcomeAndTool20Candidates']=sum(r['postReviewWorkingLabel'] in ['positive','negative'] and isinstance(r['scoringEligibility'],dict) and r['scoringEligibility'].get('eligible')=='yes' for r in comparison)
    (OUT/'independent-comparison.json').write_text(json.dumps({'summary':summary,'cases':comparison},indent=2)+'\n')
    with (OUT/'adjudication.csv').open('w') as f:
        w=csv.writer(f);w.writerow(['case_id','repo','task','first_pass','same_agent_verification',
            'independent_label','post_review_working_label','reason','start_at','end_at','scoring_eligibility','tim_label','tim_reason'])
        for r in comparison:w.writerow([r['caseId'],r['repo'],r['task'],r['firstPassVerbatim'],
            r['sameAgentVerification'],r['independentLabel'],r['postReviewWorkingLabel'],r['independentReason'],
            r['independentStartAt'],r['independentEndAt'],str(r['scoringEligibility']),'',''])
    print(json.dumps(summary,indent=2))


if __name__=='__main__':main()
