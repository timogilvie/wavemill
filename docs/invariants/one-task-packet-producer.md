---
title: One task-packet producer
rule: The controller prepares the packet and post-expansion route; planner prompts only read them.
guard: tools/check-one-task-packet-producer.ts
group: coding
---

# One task-packet producer

For a planning attempt, the controller alone writes `task-packet*.md` and `.post-expansion-route.json`. Planner prompts read the packet and never run issue expansion or routing tools that rewrite these bound inputs. The controller's task-inputs gate prepares and binds the packet before approval, and `expanded_reroute_gate` owns routing after expansion.

Guard: `tools/check-one-task-packet-producer.ts` scans stage prompts. See also [inputs before approval](inputs-before-approval.md) for the preparation and binding contract.
