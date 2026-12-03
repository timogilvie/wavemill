# HOK-3548 Claude auth environment replay

The HOK-3548 task packet records the 2026-11-30 restart: `.env` hydration
published an Anthropic key into tmux, Claude presented its custom-key prompt,
then an empty key balance exhausted coding retries. A resumed coder's valid
completion was stranded behind the earlier failed result.

The incident store did not contain a HOK-3548 evidence JSONL in this checkout.
This fixture uses the packet's stated symptoms and date, without inventing a
key, account identity, or a precise incident timestamp. Its one-tick recovery
oracle rejects the old retryable credit-failure policy.
