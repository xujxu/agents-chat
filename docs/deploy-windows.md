# First-time deployment on Windows 11

This guide installs Agents-Chat as a background service (a Scheduled Task) on a
Windows 11 machine that has never run it before. It takes about 15 minutes, most
of it waiting for the first build.

When you are done:

- the app runs at `http://localhost:3000` and restarts automatically if it exits,
- it starts again when you sign in to Windows or reconnect to your session, and
  comes back within 5 minutes if its processes are killed while you are signed in,
- later updates are one command and roll back automatically if they fail.

The examples use these folders; you can choose others:

| Folder | Purpose |
|---|---|
| `C:\src\agents-chat` | Your git checkout. You only run the scripts from here. |
| `C:\agents-chat` | The deployment folder created by the scripts. The app runs from here. |

## 1. Install the prerequisites

Open **PowerShell** (normal, not elevated) and install Git:

```powershell
winget install --id Git.Git -e
```

Install **Node.js 24** (the version the project is tested with): open
<https://nodejs.org/dist/latest-v24.x/>, download `node-v24.*-x64.msi` and run it
with the default options. It installs for all users in `C:\Program Files\nodejs`,
which the background task uses. Do not use `winget install OpenJS.NodeJS.LTS`:
that now installs Node.js 26, which the project does not support yet. If you
already have another version, uninstall it first (`winget uninstall OpenJS.NodeJS.LTS`
or **Settings → Apps**).

Close and reopen PowerShell so the new `PATH` is picked up, then check the versions:

```powershell
git --version
node -v        # must be v24.x
```

You also need about 2 GB of free disk space on the drive that holds `C:\agents-chat`.

## 2. Get the code

```powershell
git clone https://github.com/huanyingtianhe/agents-chat.git C:\src\agents-chat
```

The deploy script builds whatever is on the default branch (`main`) of this
clone's `origin`.

## 3. Create the configuration file

The app reads its settings from `C:\agents-chat\shared\.env.local`. Create the
folder and the file with a random secret and a local admin account:

```powershell
New-Item -ItemType Directory -Force C:\agents-chat\shared | Out-Null

$secret = [Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }) -as [byte[]])
@"
NEXTAUTH_SECRET=$secret
NEXTAUTH_URL=http://localhost:3000
ADMIN_USERNAME=admin
ADMIN_PASSWORD=choose-a-strong-password
"@ | Set-Content -Encoding ascii C:\agents-chat\shared\.env.local

notepad C:\agents-chat\shared\.env.local   # change ADMIN_PASSWORD, then save
```

All other settings (Microsoft Entra ID or GitHub sign-in, Dev Tunnel, Azure Relay,
logging) are optional. `C:\src\agents-chat\.env.example` lists them; see
[Environment variables](../README.md#environment-variables).

## 4. Deploy

Open **PowerShell as Administrator** (Start → type *PowerShell* → *Run as
administrator*) and run:

```powershell
cd C:\src\agents-chat
Set-ExecutionPolicy -Scope Process Bypass -Force   # allow the repo scripts in this window only
.\scripts\deploy.ps1 -ProjectDir C:\agents-chat -NoTunnel
```

`-NoTunnel` serves the app on this machine only. To reach it from other devices
over HTTPS, set up a Dev Tunnel afterwards (step 7).

What happens:

1. The script checks the prerequisites. If something is missing it prints
   `Preflight failed:` with the reason and changes nothing (exit code 2).
2. It clones the repository into `C:\agents-chat\repo`, runs `npm ci` and
   `npm run build`. This is the slow part (5–10 minutes the first time).
3. It copies the build into `C:\agents-chat\releases\<commit>-<time>\`, points
   `C:\agents-chat\current` at it and registers the Scheduled Task
   **Agents-Chat-Startup**, which runs as your account when you sign in or
   reconnect, and every 5 minutes restarts the app if it is not running.
4. It starts the task and waits up to 2 minutes for `http://localhost:3000/api/health`.

On success it prints the installed release and exits with code 0.

## 5. Check that it works

```powershell
Invoke-RestMethod http://localhost:3000/api/health          # ok: True and the deployed commit
.\scripts\update.ps1 -ProjectDir C:\agents-chat -Status     # installed release, previous ones, last result
Get-ScheduledTask -TaskName Agents-Chat-Startup | Select-Object TaskName, State
```

Open <http://localhost:3000> in a browser and sign in with `ADMIN_USERNAME` /
`ADMIN_PASSWORD` from step 3.

Tip: `$env:AGENTS_CHAT_PROJECT_DIR = 'C:\agents-chat'` lets you omit `-ProjectDir`
in the current window.

## 6. Add an agent

The chat needs at least one ACP agent, for example the GitHub Copilot CLI.
Install it and sign in **as the same Windows user** that runs the task:

```powershell
npm install -g @github/copilot
copilot          # complete the sign-in, then exit
(Get-Command copilot).Source   # note the full path
```

In the app, open the **Agents** panel → **+** → **Add Agent in Server** and enter:

- **Agent ID**: `copilot`, **Display Name**: `GitHub Copilot`
- **Command**: the full path printed above (for example `C:\Users\<you>\AppData\Roaming\npm\copilot.cmd`)
- **Arguments**: `--acp`
- **Working Directory**: the project folder the agent should work in

Using the full path avoids "command not found" errors in the background task.
See [Agents](../README.md#agents) for other agents.

## 7. Optional: reach the app from other devices (Dev Tunnel)

A [Dev Tunnel](https://learn.microsoft.com/azure/developer/dev-tunnels/overview)
gives the app a fixed public `https://` address. Run these in a **normal**
(not elevated) PowerShell, as the same Windows user the task runs as:

```powershell
winget install --id Microsoft.devtunnel -e
# Close and reopen PowerShell so devtunnel is on PATH
devtunnel user login                              # sign in with a Microsoft or GitHub account
devtunnel create agents-chat --allow-anonymous    # anyone with the URL reaches the sign-in page
devtunnel port create agents-chat -p 3000
devtunnel show agents-chat                        # copy the URL ending in -3000.<region>.devtunnels.ms
```

Add both values to `C:\agents-chat\shared\.env.local`:

```
DEV_TUNNEL_NAME=agents-chat
DEV_TUNNEL_URL=https://<id>-3000.<region>.devtunnels.ms
```

In tunnel mode the app replaces `NEXTAUTH_URL` in that file with `DEV_TUNNEL_URL`,
so sign in through the tunnel URL from then on (also on this PC). If you use
GitHub sign-in, change the OAuth app's callback URL to
`https://<id>-3000.<region>.devtunnels.ms/api/auth/callback/github`
(see [Optional: sign in with GitHub](#optional-sign-in-with-github)).

Switch the task to tunnel mode and restart (elevated PowerShell):

```powershell
C:\agents-chat\current\scripts\install-scheduled-task.ps1 -Tunnel DevTunnel -Port 3000
C:\agents-chat\current\scripts\restart.ps1
```

Check after about 30 seconds:

```powershell
Invoke-RestMethod https://<id>-3000.<region>.devtunnels.ms/api/health
```

Updates keep tunnel mode. To turn the tunnel off again, run the same commands with
`-Tunnel None` and set `NEXTAUTH_URL=http://localhost:3000` in `.env.local`.

## 8. Day-to-day commands

Run from `C:\src\agents-chat` in an elevated PowerShell (after
`Set-ExecutionPolicy -Scope Process Bypass -Force`):

```powershell
git pull                                                         # get the latest deploy scripts
.\scripts\update.ps1  -ProjectDir C:\agents-chat               # build and switch to the latest main
.\scripts\update.ps1  -ProjectDir C:\agents-chat -DryRun       # show what an update would do
.\scripts\restore.ps1 -ProjectDir C:\agents-chat -AcceptDataLoss   # go back to the previous version and its data
C:\agents-chat\current\scripts\restart.ps1                      # restart after editing shared\.env.local
```

The app code is fetched into `C:\agents-chat\repo` by the scripts; `git pull`
only keeps the deploy scripts themselves current. If an update fails its health
check, the previous version and its chat data are put back automatically. See
[Updating on Windows](update-windows.md) for all update and rollback options.

While the task is enabled it restarts the app within 5 minutes of it stopping. To
keep the app stopped (for example to run it by hand on the same port), first run
`Disable-ScheduledTask -TaskName Agents-Chat-Startup`, then stop its processes;
`restart.ps1` enables the task again.

## Optional: sign in with GitHub

1. Open <https://github.com/settings/developers> → **OAuth Apps** → **New OAuth App**.
2. Set **Homepage URL** to your `NEXTAUTH_URL` (for example `http://localhost:3000`) and
   **Authorization callback URL** to `NEXTAUTH_URL` followed by
   `/api/auth/callback/github` (for example `http://localhost:3000/api/auth/callback/github`).
   Scheme, host and port must match `NEXTAUTH_URL` exactly.
3. Register the app, then **Generate a new client secret**.
4. Add these lines to `.env.local` (step 3) and restart the app:

   ```
   GITHUB_CLIENT_ID=<client id>
   GITHUB_CLIENT_SECRET=<client secret>
   GITHUB_ALLOWED_EMAILS=you@example.com
   ```

   To restart, see [Change settings without updating](update-windows.md#change-settings-without-updating).

A GitHub OAuth app has a single callback URL. If you change `NEXTAUTH_URL` (for
example to a tunnel or HTTPS address), update the callback URL as well, or create
a separate OAuth app for each address.

## Run without signing in (optional)

By default the app runs only while you are signed in to Windows. To run it from
boot without a signed-in user, choose this at the first deploy:

```powershell
.\scripts\deploy.ps1 -ProjectDir C:\agents-chat -NoTunnel -TaskLogonType S4U -TaskTriggerType AtStartup
```

To change it on an existing install (elevated PowerShell; use `-Tunnel DevTunnel`
if you set up step 7):

```powershell
C:\agents-chat\current\scripts\install-scheduled-task.ps1 -Tunnel None -Port 3000 -LogonType S4U -TriggerType AtStartup
Start-ScheduledTask -TaskName Agents-Chat-Startup
```

## Optional: warm standby (failover)

A second Windows server (the *standby*) can take over if this one (the *primary*) fails.
The primary uploads a copy of the chat and settings databases to Azure Blob Storage
every 15 minutes, only when something changed. On the standby you restore the latest copy
and start the app. You lose at most the last snapshot interval of changes. Replies that
were in progress stop, and agent sessions start fresh. This is off by default, and nothing
runs unless you turn it on.

**One-time setup**

1. Create a storage account with a private container, and give each server's
   `az login` account access. These are the example names; use your own:

   ```powershell
   az group create -n xujxagentrg -l southeastasia --subscription <subscription id>
   az storage account create -n xujxstgagent -g xujxagentrg -l southeastasia --sku Standard_ZRS `
     --min-tls-version TLS1_2 --allow-blob-public-access false --allow-shared-key-access false --subscription <subscription id>
   az storage container create --account-name xujxstgagent -n agents-chat-snapshots --auth-mode login --subscription <subscription id>
   az role assignment create --role "Storage Blob Data Contributor" --assignee <user or identity> `
     --scope (az storage account show -n xujxstgagent -g xujxagentrg --subscription <subscription id> --query id -o tsv)
   ```

   Put the storage account in the standby's region, so it survives an outage of the
   primary's region.

2. On the primary, add these lines to `C:\agents-chat\shared\.env.local`. There is no need
   to restart; the watchdog picks them up within a minute:

   ```
   FAILOVER_ROLE=backup
   FAILOVER_STORAGE_ACCOUNT=xujxstgagent
   FAILOVER_SUBSCRIPTION=<subscription id>
   ```

   Check it: `service-watchdog.log` shows `Failover role: backup`, and
   `C:\agents-chat\shared\logs\failover.log` shows `Uploaded snapshot ...`. You can also run
   `C:\agents-chat\current\scripts\failover.ps1 list`. Uploads use the `az login` of the
   task's user.

3. Prepare the standby with the same deployment (steps 1–7), but keep the app stopped:
   - Use the same `.env.local`, including the same `NEXTAUTH_SECRET`, with `FAILOVER_ROLE=off`.
   - Use the same agents at the same paths.
   - Sign in to `az`, `devtunnel` and the agent CLIs.
   - Run `Disable-ScheduledTask -TaskName Agents-Chat-Startup`.

**Fail over** (elevated PowerShell on the standby)

1. Make sure the primary is not running. If it can still be reached, stop it with
   `Disable-ScheduledTask` and stop its processes. Two servers must never host the same
   tunnel at once.
2. Restore the latest snapshot. Add `-DryRun` first to only download and verify it:

   ```powershell
   C:\agents-chat\current\scripts\failover.ps1 restore
   C:\agents-chat\current\scripts\restart.ps1
   ```

   The old databases are kept in `C:\agents-chat\failover\pre-restore-<time>`. To restore an
   older snapshot, pass `-Snapshot <id>` from `failover.ps1 list`.
3. The standby now hosts the same Dev Tunnel, so the URL and the Teams bot endpoint do not
   change.
4. To keep backups going from the standby, set `FAILOVER_ROLE=backup` in its `.env.local`
   and run `failover.ps1 snapshot -TakeOver` once. Snapshots refuse to overwrite another
   server's snapshots without `-TakeOver`.

To move back, run the same steps the other way round.

### Automatic failover

With `FAILOVER_ROLE=auto` on both servers, they share a lease (`lease.json` in the same
container). The server that holds the lease serves the app and uploads snapshots. The other
server keeps its watchdog running but leaves the app stopped. A failover agent in each
watchdog checks the lease every 30 seconds:

- The holder renews the lease while its app is healthy. If the app stays unhealthy for 5
  minutes, it stops renewing.
- The standby takes over when the lease has not been renewed for `FAILOVER_TAKEOVER_MINUTES`
  (10 by default) and the public URL (`DEV_TUNNEL_URL`/api/health) fails three checks in a
  row. It restores the latest snapshot, uploads a fresh one, and then starts the app.
- A server that sees the other one holding the lease stops its app within 30 seconds.

**Turn it on.** First complete the one-time setup above on both servers. Both `.env.local` files
must have the same `DEV_TUNNEL_URL`; `auto` refuses to run without it. Then run the same command
in an elevated PowerShell on each server, from `C:\src\agents-chat` after `git pull`. Run it on the
primary first, then on the standby:

```powershell
.\scripts\failover.ps1 enable-auto
```

It finds the deployment root from the Scheduled Task, and refuses with the reason and the next step
when something isn't right.

- **On the primary**, where no server holds the lease yet, it:
  1. checks that the app is healthy here;
  2. runs `update.ps1`;
  3. claims the lease;
  4. sets `FAILOVER_ROLE=auto`;
  5. waits until this server serves and the public URL answers.

  The app keeps running; changing the role doesn't restart it. The claiming server keeps its own
  data. If the latest snapshot came from the other server, it refuses unless you add `-Force`.
- **On the standby**, where the other server holds the lease, it:
  1. checks that the public URL is healthy and that the holder renews the lease;
  2. sets `FAILOVER_ROLE=auto`;
  3. runs `update.ps1`;
  4. starts the task;
  5. waits until this server stands by with the app stopped.

  The role is set before the task starts, so the app never starts here.

Each change to `.env.local` keeps the old file as `.env.local.bak-<time>`. Add `-SkipUpdate` to
leave out `update.ps1`. Running it again is safe.

**Test it.** Run a planned handover each way, preferably at a quiet time, because replies in
progress stop:

1. On the primary, run `.\scripts\failover.ps1 handover`. It waits for running replies (up to 10
   minutes; `-DrainSeconds 60` shortens it), stops the app, uploads a final snapshot and releases
   the lease. The standby restores that snapshot and starts within about a minute. If it doesn't
   take over within 2 minutes, the primary takes the lease back and serves again.
2. Check that the public URL works and shows your recent chats, send a message to an agent, and
   run `failover.ps1 status` on both servers: the standby now holds the lease and serves. Run
   `devtunnel show <tunnel>`; it should show 1 host.
3. On the new holder, run `.\scripts\failover.ps1 handover` to move back. The original primary
   should have the changes made in step 2.

**Turn it off.** Run `.\scripts\failover.ps1 disable-auto` on the standby first, then on the server
that holds the lease:

- **On the standby**, it stops and disables the task, then sets `FAILOVER_ROLE=off`.
- **On the holder**, it sets `FAILOVER_ROLE=backup`. The app keeps serving and uploading snapshots.
  The holder refuses until every other server has run `disable-auto` and recorded that it is off,
  because a standby still on `auto` would take over and both would serve. It also refuses when it
  can't read those records. Add `-Force` only if there is no other server.

Each server records its role in `hosts/<computer name>.json` in the container; `failover.ps1 status`
shows them.

Don't change a standby's role away from `auto` by hand while its task is enabled. With any other
role, the watchdog starts the app.

**Commands** (elevated PowerShell, in `C:\agents-chat\current\scripts`):

| Command | What it does |
|---|---|
| `failover.ps1 status` | Shows the lease holder, the latest snapshot, each server's role and what the local agent is doing. |
| `failover.ps1 enable-auto [-SkipUpdate] [-Force]` | Turns automatic failover on here (see above). |
| `failover.ps1 disable-auto [-Force]` | Turns it off here (see above). |
| `failover.ps1 handover [-DrainSeconds 600]` | On the holder: waits for running agent replies (up to 10 minutes by default), stops the app, uploads a final snapshot and releases the lease. The other server takes over within a minute. If it doesn't within 2 minutes (for example, its task isn't running), this server takes the lease back and serves again. |
| `failover.ps1 takeover [-Force]` | On the standby: takes the lease now. It is refused while the public URL is healthy unless you add `-Force`, which loses the holder's changes since its last snapshot. |

Logs: `shared\logs\failover.log` (agent) and `service-watchdog.log` (app start and stop).
While a server is on standby, `deploy.ps1` and `restart.ps1` install and restart as usual
but skip the health check, because the app is meant to be stopped.

**Limitations**

- An unplanned takeover loses changes made since the last snapshot
  (`FAILOVER_SNAPSHOT_MINUTES`). A planned `handover` loses nothing.
- When the old holder comes back, or after `takeover -Force`, both servers can serve for up
  to about 30 seconds before the old holder stops.
- A holder that can't reach storage keeps serving while its app is healthy. The standby
  doesn't take over while the public URL is healthy. If the holder's app is also unhealthy
  for 5 minutes plus `FAILOVER_TAKEOVER_MINUTES`, the holder stops its app, because the
  standby may have taken over, and it doesn't serve again until it can read the lease.
- A server that starts while storage is unreachable serves only if it was serving when it
  last read the lease (not after a handover, a step-down or an unfinished restore), after
  two takeover periods, and only while the public URL is down.
- Snapshots carry the lease epoch, and `latest.json` is replaced only if nobody published in
  the meantime, so a server that lost the lease can't overwrite the new holder's snapshot.
- If restoring a snapshot keeps failing, the server keeps retrying and doesn't serve or
  renew the lease, so the other server can take it back.
- The servers must have different computer names; the lease records the holder by name.
- The standby takes over only when the holder stops renewing. If the holder's app is healthy
  but its tunnel is down, the holder keeps renewing and the standby doesn't take over;
  restart the tunnel or run `handover`.
- The service trusts the agent's decision only while it is fresh. It restarts an agent that
  hasn't written a heartbeat for 5 minutes. If no fresh "serve" decision arrives for
  `FAILOVER_TAKEOVER_MINUTES` minus 1 minute, for example because storage requests hang, it
  stops the app, because the standby may have taken over. The app starts again on the next
  fresh "serve".
- If `.env.local` can't be read, the service keeps the last role it read. When it can't
  read the file at startup, it starts nothing until it can.
- With `FAILOVER_ROLE=auto`, `deploy.ps1` refuses to switch to a release from before
  automatic failover, which would serve without the lease. If a failed update would roll
  back to such a release, it leaves the task stopped and disabled; run
  `failover.ps1 enable-auto` to update and start it again.

| Setting | Default | Meaning |
|---|---|---|
| `FAILOVER_ROLE` | `off` | `backup` uploads snapshots from this server. `auto` turns on automatic failover (see above). |
| `FAILOVER_TAKEOVER_MINUTES` | `10` | `auto` only: minutes without a lease renewal before the standby takes over (at least 3). |
| `FAILOVER_STORAGE_ACCOUNT` | | Storage account name (required for `backup` and `failover.ps1`). |
| `FAILOVER_CONTAINER` | `agents-chat-snapshots` | Container for the snapshots. |
| `FAILOVER_SUBSCRIPTION` | Azure CLI default | Subscription id whose `az login` account is used. |
| `FAILOVER_SNAPSHOT_MINUTES` | `15` | Minutes between snapshots (at least 5). |
| `FAILOVER_KEEP_DAYS` / `FAILOVER_KEEP_COUNT` | `7` / `20` | Older snapshots are deleted, but the newest `FAILOVER_KEEP_COUNT` are always kept. |

## Troubleshooting

| Symptom | What to do |
|---|---|
| `...deploy.ps1 cannot be loaded because running scripts is disabled` | Run `Set-ExecutionPolicy -Scope Process Bypass -Force` in that window first. |
| `Preflight failed: Run elevated` | Open PowerShell with *Run as administrator*. |
| Tunnel URL does not respond | Check `C:\agents-chat\shared\logs\start-service-child.log`. Run `devtunnel user show` as the task user; if signed out, run `devtunnel user login` again. Unused tunnels expire after 30 days: recreate it with the steps above. |
| GitHub says *The redirect_uri is not associated with this application* | The OAuth app's callback URL does not match `NEXTAUTH_URL`; see [Optional: sign in with GitHub](#optional-sign-in-with-github). |
| `Preflight failed: .env.local not found` | Create `C:\agents-chat\shared\.env.local` (step 3). |
| `Preflight failed: A service/task with this name already exists` | An older Agents-Chat task exists. Migrate it with `-ImportFrom <old checkout>` instead, or remove it with `Unregister-ScheduledTask Agents-Chat-Startup`. |
| `Health check ... did not pass` | Read `C:\agents-chat\shared\logs\service-watchdog.log` and `start-service-child*.log`. A missing `NEXTAUTH_SECRET` or a port already in use (`Get-NetTCPConnection -LocalPort 3000`) are common causes. |
| The app stops when you sign out | Expected with the default task: signing out closes it. When you leave a remote session, close the window (disconnect) instead of signing out. If a sign-out is cancelled (for example by an app with unsaved work), the session stays signed in and the task restarts the app within 5 minutes. To keep it running while signed out, see *Run without signing in*. |
| An install from before December 2026 does not come back after a reconnect | Older installs only start at sign-in. Re-register the task once from an elevated PowerShell, passing the `-Tunnel`, `-Port`, `-LogonType` and `-TriggerType` it was installed with (the running app is not interrupted): `C:\agents-chat\current\scripts\install-scheduled-task.ps1 -ProjectDir C:\agents-chat\current -Tunnel DevTunnel -Port 3000` |
| Agent fails to start | Use the full path to the agent executable and make sure it is signed in as the task's user. |

To uninstall: `.\scripts\deploy.ps1 -ProjectDir C:\agents-chat -RemoveTask`, then
delete `C:\agents-chat` (this deletes the chat history in `shared\.data`).
