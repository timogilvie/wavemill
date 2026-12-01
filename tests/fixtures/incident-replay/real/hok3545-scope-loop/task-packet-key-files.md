## 2. Technical Context

### Key Files
- `shared/schemas/workflow-decision.schema.json` (new) - Schema for the append-only JSONL log.
- `shared/lib/workflow-classifier.ts` (new) - Main classification logic and hard rules.
- `shared/lib/workflow-example-store.ts` (new) - Holds gold labels and performs nearest-example matching.
- `tools/prompts/workflow-classifier.md` (new) - Prompt template.
- `tools/workflow-shadow-report.ts` (new) - CLI script for the weekly report.
- `tools/get-backlog.ts` - Target for displaying proposals and capturing the 1-key override.
- `shared/fixtures/workflow-gold-labels.json` (new) - Static storage of the 150 gold labels.

### Relevant Subsystem Specs
