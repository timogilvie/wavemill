# HOK-3442 never-started session

This fixture tests the HOK-3746 fix for coding attempts whose session never started (pending: sessionRef never resolved). Before the fix, these attempts were classified as `coding-exited-without-result` with model-fault attribution. With typed exitEvidence, a never-started session (sessionStarted: false) is reclassified as harness-fault / unattributed.
