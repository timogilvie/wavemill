# HOK-3586 blocked-completion replay

Sanitized success-path evidence from the HOK-3544 Codex coding-stage refusal
on 2026-12-02. The progress probe did not supply `agentBackgroundLive`, while
the Codex owned-session record said the agent was idle. The mill reported
“evidence unavailable” and a person sent `advance`.

The replay is consumed directly by the blocked-completion lifecycle test. On
the pre-fix path, absent background-work evidence refused auto-advance and
requested a person. With the shared stage disposition, the owned-session idle
event settles the coder; the valid completion advances with no operator touch.
Sensitive command lines, argv, credentials and local paths are omitted.
