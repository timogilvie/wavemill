---
title: Running the mill on a cloud host
---

# Running the mill on a cloud host

The mill can run on a Linux server instead of a Mac (HOK-3744). It runs the
same way as on a Mac, inside tmux. You reach the server through AWS SSM
Session Manager and attach to its tmux session to watch or step in.

The server is defined in hokusai-infrastructure
(`environments/wavemill-mill-server.tf`). It has no public address and accepts
no connections. Its data disk holds the repo, the mill's state, worktrees and
the CLI logins, so replacing the server loses none of them. AWS snapshots the
disk daily and keeps seven.

**Only one mill may drive a repo at a time.** Two mills on one repo compete
for the same Linear issues, PR labels and branches. The server therefore never
starts the mill until you enable it, and cutover (below) stops the Mac's mill
first.

## 1. Create the server

1. Approve the monthly cost. It is stated at the top of
   `wavemill-mill-server.tf`: about $306 a month for an `m7i.2xlarge`.
2. In hokusai-infrastructure, set `wavemill_mill_server_enabled = true` and
   merge to `main`. CI applies the change. The daily snapshots need the DLM
   permissions from the scan-disk change (PR 107), so merge that first.
3. Find the server and connect. You need the AWS CLI and the
   [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html):

   ```bash
   id=$(aws ec2 describe-instances --region us-east-1 \
     --filters Name=tag:Name,Values=wavemill-mill-development Name=instance-state-name,Values=running \
     --query 'Reservations[0].Instances[0].InstanceId' --output text)
   aws ssm start-session --region us-east-1 --target "$id"
   ```

4. Check that first boot finished: `sudo tail -3 /var/log/wavemill-mill-setup.log`
   ends with `Setup finished`.

## 2. Give the server its own credentials

Make every credential for this server alone, so you can revoke it without
touching your own logins:

| Variable | What to create |
|---|---|
| `GH_TOKEN` | A fine-grained GitHub token for the wavemill repo only: Contents, Pull requests, Issues and Workflows read/write; Actions and Commit statuses read. Give it an expiry date. |
| `LINEAR_API_KEY` | A new Linear API key used only by this server. |
| `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` | `claude setup-token` on your Mac uses your Claude subscription; an API key bills the API instead. |
| `OPENAI_API_KEY` | For Codex. You can instead run `codex login --device-auth` on the server in step 3. |
| `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY` | For the providers enabled in `.wavemill-config.json`. |
| `HOKUSAI_API_TOKEN` | Read by the Hokusai router and contributions when your local config enables them. |

Put them in the server's secret from your Mac. Write the JSON to a private
file, not on the command line, so the keys stay out of your shell history:

```bash
umask 077
$EDITOR /tmp/mill-env.json   # {"GH_TOKEN": "...", "LINEAR_API_KEY": "...", ...}
aws secretsmanager put-secret-value --region us-east-1 \
  --secret-id hokusai/development/wavemill/mill-env --secret-string file:///tmp/mill-env.json
rm /tmp/mill-env.json
```

The mill service reads the secret each time it starts. After you change it,
restart the service with `sudo systemctl restart wavemill-mill`.

**Which Claude credential each process uses.** The mill and the agents it
launches read `CLAUDE_CODE_OAUTH_TOKEN` from `/run/wavemill/env`. Stage tools
that an agent runs through its Bash tool, such as the reviewer's
`tools/review-changes.ts`, do not get that token: the agent's tool environment
leaves it out. They use the mill user's stored Claude login
(`~/.claude/.credentials.json`) instead, so step 3 has you log in once as the
mill user. Without the stored login, a Claude review fails as
`review-cli-auth-failure` and the mill escalates it once with "authenticate
Claude as the mill user" instead of retrying it.

## 3. Set up the repo

`/data` belongs to root, so first create the repo folder for the `mill` user:

```bash
sudo install -d -o mill -g mill /data/wavemill
```

In the SSM session, `mill-shell` opens a shell as the `mill` user with the
secret's variables set. First, check the `gh` version — the mill requires
`gh` 2.49.0 or later:

```bash
mill-shell
gh --version
```

The output should show at least `gh version 2.49.0`. If your server has an
older version, upgrade with `sudo apt update && sudo apt upgrade gh` (or the
appropriate package manager for your Linux distribution).

Once that's verified, set up the repo:

```bash
gh auth setup-git
git config --global user.name "<name>"
git config --global user.email "<github noreply address>"
git clone https://github.com/timogilvie/wavemill.git /data/wavemill
cd /data/wavemill
git checkout auto/integration   # the branch your Mac's checkout runs from
npm ci
```

Copy your Mac's `.wavemill-config.local.json` to `/data/wavemill`. It is
gitignored and holds per-developer settings such as `mill.baseBranch` and
`integration.enabled`. Over SSM, paste it with `cat > .wavemill-config.local.json`.
Then change two things in it for the server:

- Set `observer.alerts.push.url` to a private [ntfy](https://ntfy.sh) topic,
  so alerts reach your phone. Desktop notices do nothing on a server.
- Set `eval.aggregation.repos` to `[]`, or to paths that exist on the server.

Copy your Mac's native-agent certifications to the server's
`~/.wavemill/native-agent-certifications` (owned by `mill`). They aren't tied
to a host. Without them the mill's preflight finds no certifications, then
certifies every model again and runs live coding canaries, which costs money.

Run `claude` once in `/data/wavemill` to finish its first-run screens, trust
the folder and log in with `/login` (this writes the stored login that stage
tools use, see step 2), then exit. Do the same for `codex`; to use a ChatGPT subscription instead of
`OPENAI_API_KEY`, run `codex login --device-auth` first. Start `claude` inside
tmux (`tmux new -s setup claude`); a bare SSM session may close it at once. Agents launched by the
mill cannot answer those screens.

Leave `mill-shell` (`exit`), then put the `wavemill` command on the path:

```bash
sudo ln -sf /data/wavemill/wavemill /usr/local/bin/wavemill
```

Check that the server can read the backlog and plan a launch:

```bash
mill-shell
bash tests/script-interpreters.test.sh
npx tsx tools/get-backlog.ts wavemill
wavemill mill --dry-run
```

## 4. Cut over from the Mac

1. On the Mac, let in-flight tasks finish, then stop the mill: type `q` in
   the mill window. Mill state is per host, so a task still running on the
   Mac is not picked up by the server.
2. On the server, start the mill once by hand. On a repo's first start it
   asks for confirmation, which systemd cannot answer:

   ```bash
   mill-shell
   wavemill mill      # answer the prompt, then type q to stop it
   exit
   ```

3. Enable the service. From now on it starts the mill at every boot, and also
   on a replaced server:

   ```bash
   sudo systemctl enable --now wavemill-mill
   sudo touch /data/wavemill-service-enabled
   ```

## Day to day

- **Watch the mill:** `mill-attach`. Leave with Ctrl+B then D; the mill keeps
  running.
- **Monitor the mill with Claude:** `mill-monitor` starts Claude Code as
  `mill` in its own tmux server, or reattaches to it; then run
  `/loop /mill-monitor`. It needs the skills linked into the `mill` user's
  `~/.claude` (below). Leave with Ctrl+B then D.
- **Service log:** `journalctl -u wavemill-mill`. The mill's own logs are where
  they are on a Mac, under `/data/wavemill/.wavemill/`.
- **Restart:** `sudo systemctl restart wavemill-mill`.
  A restart resumes in-flight tasks. Nobody can answer the task picker under
  systemd, so the picker does what `taskSelection.enterAction` says Enter
  does: this repo sets `wave`, which fills the free slots with the
  recommended wave. Set it to `none` in `.wavemill-config.local.json` to start
  no new tasks on a restart.
- **Host failures:** CloudWatch moves the server to new hardware when AWS's
  system check fails, and reboots it when the operating system stops
  responding. Both alert the `hokusai-alerts-development` SNS topic. The mill's
  own alerts go to the ntfy topic.

## Set up the monitor

First boot doesn't install this; do it once in an SSM session:

```bash
sudo -u mill mkdir -p /data/home/mill/.claude/skills
for s in mill-monitor root-cause-issue; do
  sudo -u mill ln -sfn /data/wavemill/skills/$s /data/home/mill/.claude/skills/$s
done
sudo -u mill ln -sfn /data/wavemill/commands /data/home/mill/.claude/commands
sudo tee /usr/local/bin/mill-monitor >/dev/null <<'EOS'
#!/bin/bash
sudo /usr/local/sbin/wavemill-env || echo "Continuing without the mill environment" >&2
exec sudo -u mill -H bash -lc 'set -a; [ -r /run/wavemill/env ] && . /run/wavemill/env; set +a; cd /data/wavemill; exec tmux -L monitor new-session -A -s monitor claude'
EOS
sudo chmod 755 /usr/local/bin/mill-monitor
```

The monitor uses its own tmux server because stopping the mill service kills
the mill's tmux server. From a Mac, open it directly with
`aws ssm start-session --target "$id" --document-name AWS-StartInteractiveCommand --parameters 'command=["mill-monitor"]'`
(the same works with `mill-shell` and `mill-attach`).

## Move back to the Mac

```bash
sudo systemctl disable --now wavemill-mill
sudo rm /data/wavemill-service-enabled
```

Then start the mill on the Mac. To stop paying for the server's compute while
keeping its disk, stop the instance with `aws ec2 stop-instances`. Turning it
off in Terraform fails on purpose until the data disk is removed from state,
so the disk is never deleted by accident.
