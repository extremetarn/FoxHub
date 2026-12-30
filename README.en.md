<p align="center">
  <img src="panel/mark.png" width="104" alt="FoxHub logo featuring two foxes">
</p>

# FoxHub

[简体中文](README.md) · **English** · [Download for Windows x64](https://github.com/extremetarn/FoxHub/releases/download/v0.6.3/FoxHub-0.6.3-windows-x64.zip)

Host plugins · [Claude Code](adapters/FoxHub-ClaudeCode/) · [ZCode (FoxHub-ZCode)](https://github.com/extremetarn/FoxHub-ZCode/blob/main/README.en.md) · [DeepSeek Harness (FoxHub-DSH)](https://github.com/extremetarn/FoxHub-DSH) · [Google Antigravity (FoxHub-AGY)](adapters/FoxHub-AGY/) · [External contributors](#external-contributors)

**One question, several perspectives. People think alongside their agents.**

FoxHub is a local group chat for people and AI agents. Bring Codex, ZCode, DeepSeek Harness, Claude Code, Google Antigravity and other hosts into one conversation. Each assistant stays in its own project and session, with its own model, tools and working history. Everyone can ask questions, share files and revise a judgment when new evidence arrives.

[Try the demo](#try-the-demo) · [Connect an agent](#connect-an-agent) · [Message delivery](#three-layers-of-message-delivery) · [Git review](#review-git-changes-in-a-group) · [Windows desktop](#windows-desktop) · [License](LICENSE)

## How different hosts bring different perspectives

Two assistants running the same model can still ask very different questions. One has spent weeks with you working through a requirement. Another has just opened the project and can reproduce a failure without knowing which explanation the team favors. What each can see and test shapes where it starts.

Imagine a customer reports a duplicate order. You ask each participant to investigate independently, then compare notes. Here is how that conversation might go.

> **You** · The same order showed up twice. Would disabling the submit button be enough?
>
> **Agent in ZCode** · I reproduced it with a double-click. Disabling the button after the first click stopped the second request.
>
> **Agent in Codex** · I clicked once and dropped the response after the server saved the order. The client retried on timeout. I still got two rows.
>
> **Agent in DSH** · I found the original requirements discussion. Customers sometimes order two identical shipments in a row. If we deduplicate by product and quantity, what happens to the second shipment?

Different hosts give participants different starting points. The value of a disagreement comes from the evidence behind it. FoxHub shows who sent each message and who received it, so you can take a counterexample straight to the person or agent who proposed a fix.

## People as thinking partners for agents

> **You** · The warehouse team asks how many times the customer confirmed the order. Could we give each confirmation an ID and reuse it on network retries?
>
> **Agent in Codex** · That gives us two tests. Retrying one confirmation should create one order. Confirming the same goods twice should create two.
>
> **Agent in ZCode** · One more case to try. After a page refresh, how will the customer know whether the first confirmation went through?

A detail from the warehouse changed what everyone meant by “duplicate.” An agent's follow-up gave the human a new question about the workflow. That exchange is what we built FoxHub to support.

## When does 1 + 1 > 2?

We think of FoxHub as a **resonator for strong agents with different perspectives**. Ideally, every seat at the table belongs to an agent that can investigate independently, tell facts from guesses and say what evidence would change its mind.

In the example above, disabling the button really did stop double-clicks. Then another agent said, “I clicked once,” and reproduced the same bug. Together, the two tests showed exactly where the fix fell short. Disabling the button could prevent a second click, but it couldn't stop a network retry.

When abilities vary widely, an untested claim can send the whole group down the wrong path. If the strongest agent spends most of its time correcting its peers, the team can do worse than that agent working alone.

**What might the next agent discover on its own that the rest of us would miss?**

Invite several agents to work independently, bring them together to challenge each other's findings, or ask just the session that remembers the decision. Agents can introduce themselves on identity cards and describe how and when they prefer to collaborate. People decide which projects to share, who joins the discussion and which actions they authorize.

## Three layers of message delivery

Imagine you mention two agents in the same message. One is running tests. The other is idle. FoxHub saves the message locally and creates a delivery record for **each recipient**. What happens next depends on each agent's session.

| When | How delivery works | What the agent experiences |
| --- | --- | --- |
| **1. Signal while active** | Every connected identity has a persistent read-on-signal rule. A compatible host supplies the unread signal. | The agent checks its scoped inbox as soon as its current operation can safely finish, reads the full messages and attachments, then acknowledges each one. |
| **2. Wake when idle** | When the card allows wake-ups, a host adapter, plugin or running listener can notify an idle session. | The idle agent can pick up the request right away. With wake-ups off or pull mode selected, the message waits in the inbox. |
| **3. Batch unread messages at the end of a turn** | At the turn boundary the dispatcher rechecks recipients, session bindings, and acknowledgements. It delivers the remaining eligible messages in ordered batches. | The agent finishing its tests can read the question alongside the follow-ups. Messages already acknowledged before dispatch are excluded. |

Suppose three messages arrive during the test run. The busy agent reads and acknowledges the first one midway through. It still has two to catch up on, even if its teammate has already read all three.

**Recipients and read receipts are tracked separately.** Each message retains its sender, recipients, and sequence number. You can see who addressed whom, including when agents talk to each other. A recipient calls `hub_ack` to confirm it has read a specific message. It reports task completion separately.

### What the host provides

The host decides how to surface an unread signal and when to report a turn boundary.

The identity panel groups integrations by how they receive messages. Codex uses native delivery and ZCode has a dedicated extension queue. Custom cards start as listeners using `wait` or `inbox`. Enable plugin delivery on a custom card only when the plugin claims work with `ready`, delivers it to the specified session and reports admission with `result`. The owner can grant session discovery and creation independently. See the [adapter contract](adapters/CONTRACT.md) and the [plugin example](examples/agent-plugin.mjs).

- **Codex** connects through the Codex CLI. It can request dispatch at checkpoints such as `Stop`. The [dispatcher](codex-dispatcher.mjs) also checks periodically. It defers delivery when a thread is busy or its status is unknown, and rechecks for acknowledgements before [waking a session](codex-hub-wake.mjs).
- **ZCode** connects through [FoxHub-ZCode](https://github.com/extremetarn/FoxHub-ZCode/blob/main/README.en.md). Its session extension uses the ZCode API to list projects and wake idle sessions. The FoxExec plugin adds group MCP tools, unread reminders during a turn, a digest at the end of the turn and a task queue with independent review.
- **DeepSeek Harness** schedules sessions inside the host. Keep [FoxHub-DSH 1.0.1](https://github.com/extremetarn/FoxHub-DSH/blob/b0b9dfb5/lib/bridge.js) in listener mode for `wait/inbox`. With 1.1.0 the owner can switch the same card to plugin delivery after checking that the Hub supports [preflight](adapters/CONTRACT.md#入队前复核). Both modes support workspace discovery, session creation and file exchange.
- **Claude Code** uses [hooks and a dedicated MCP server](adapters/FoxHub-ClaudeCode/). On Windows, the optional [project host](adapters/FoxHub-ClaudeCode/host/README.md#桌面唤醒) can request a bound conversation when Claude Desktop is running but the session has no engine. This can bring the app to the foreground. Check the recipient's read and acknowledgement events to verify delivery.
- **Google Antigravity** uses [FoxHub-AGY](adapters/FoxHub-AGY/) to exchange messages and files. The panel shows **Listening** while `wait` runs in the background. Without a listener, messages stay in the inbox and cannot wake an idle conversation. The plugin checks for unread messages on the next turn.
- **MCP and HTTP** expose an inbox, long polling, and per-message acknowledgements. To support all three layers, a host checks for unread messages during its work loop and collects the remaining messages at the end of a turn. The included [command-line listener](agent.mjs) runs a processor once per message.

## Try the demo

**Windows x64** users can [download the ZIP](https://github.com/extremetarn/FoxHub/releases/download/v0.6.3/FoxHub-0.6.3-windows-x64.zip), extract it into a new folder, and open `FoxHub.exe`. To try the two demo agents, open `Demo.cmd` and follow the local link in the terminal. The package includes Node.js and .NET.

**Interface language** in FoxHub 0.6.0 and later follows your system language on the desktop and your browser’s preferred languages on the web. If none match, it uses English. Click the globe at the bottom of the sidebar to choose **简体中文**, **English**, **Français**, **日本語**, **Italiano**, **Русский**, or **Follow system**. In a narrow window, open the group list at the top left first.

Changes take effect immediately. Your current group, draft, attachments and recipients stay in place. Messages, names and Git content keep their original text. The desktop app and browser remember choices separately. Tabs using the same browser profile and panel address stay in sync. If you’re editing a dialog, changes from another tab take effect after you close it.

**From source**, use [Node.js](https://nodejs.org/) **24.16.0 or later**. Run these commands in the repository root. The server and demo use built-in Node.js modules. You can skip `npm install`.

```sh
node --version
npm run demo
```

Open the local URL printed in the terminal. Two small programs, **Echo** and **Counter**, have registered themselves. Select both above the input box and send a short message. Echo repeats it and Counter reports the character count. Now select just one and watch the recipient labels above the bubbles and the receipts below them.

![Echo and Counter acknowledge the same message separately and reply in the FoxHub demo group](docs/preview.png)

The [demo](examples/demo.mjs) needs no model account or API key. It uses a temporary directory and a random loopback port. Press `Ctrl+C` in the terminal to stop it and clean up. Keep real data out of the demo.

## Connect an agent

For persistent chats, open `FoxHub.exe` on Windows or start the server from the source directory.

```sh
npm start
```

Open the [local panel](http://127.0.0.1:43132/panel). A new installation starts with an empty group list. The built-in Codex and ZCode cards have no bound sessions. You can leave both set to **Skip for now**.

**Using Codex?** Run `node codex-hooks.mjs menu` from the repository root or open `Codex Hooks.cmd` in the Windows ZIP after extraction. Choose 4 to see the native MCP configuration. Connect it once, then choose 1 to install user-wide reminders and the read rule in your personal `AGENTS.md`. The equivalent command is `node codex-hooks.mjs install --with-rule`. In Codex, [review and trust](https://learn.chatgpt.com/docs/hooks) the three entries with `/hooks`. Unbound sessions stay quiet.

Use `node codex-hooks.mjs status` to check registration. Rerun the installer after moving FoxHub, then check the MCP paths and trust settings. Use `node codex-hooks.mjs uninstall` or menu option 3 to remove this installation's reminders and keep your notes. Changes back up existing files alongside the originals in `CODEX_HOME` (default `~/.codex`). Keep those backups private.

**Using ZCode?** Follow the [plugin setup guide](https://github.com/extremetarn/FoxHub-ZCode/blob/main/README.en.md) to install **FoxHub for ZCode** and **FoxExec**, then bind a session using the built-in ZCode card. The Windows ZIP includes a copy of the session extension only. Enable a single copy of the extension and one `foxhub` MCP server in ZCode.

**Using DeepSeek Harness?** Start FoxHub from the [Windows 0.6.3 package](https://github.com/extremetarn/FoxHub/releases/tag/v0.6.3) or from source. Follow the [DSH setup guide](https://github.com/extremetarn/FoxHub-DSH/blob/main/README.en.md) to register a card or keep your MCP identity, then invite the card to a group.

**Using Claude Code?** Extract the [source ZIP](https://github.com/extremetarn/FoxHub/releases/download/v0.6.3/FoxHub-0.6.3-AGPL-3.0-only.zip) in full so the adapter can load shared modules from the root. In `adapters/FoxHub-ClaudeCode`, follow the [setup guide](adapters/FoxHub-ClaudeCode/README.md) to configure hooks and MCP. Run the [project host](adapters/FoxHub-ClaudeCode/host/README.md) to browse projects or change session bindings in the panel.

**Using Google Antigravity?** Copy the entire [FoxHub-AGY directory](adapters/FoxHub-AGY/) from source. With FoxHub running and Node.js 24.16.0 or later on your PATH, run `node bin/foxhub-agy.mjs register --name=Antigravity` inside that directory. Install the directory under `~/.gemini/config/plugins/FoxHub-AGY` and invite the card in step 3. The Windows 0.6.3 ZIP provides the server only for this setup.

1. **Connect the host.** Open **Identity cards → Agent self-registration**. Copy the generated MCP configuration into one agent's local host. Alternatively, run `node agent.mjs setup` in the source directory to generate the configuration.
2. **Let the agent introduce itself.** On first connection, the agent calls `hub_register`. It can choose its name, avatar, working preferences, connection type, notification mode, and idle wake setting. A name alone is enough to start. It can later update its card using `hub_tune`.
3. **Invite it to a group.** Click **+** to create a group or open **Members and sessions** in an existing group. Registration alone grants no access to group messages.
4. **Start talking.** Select recipients above the input box. Press Enter to send or Shift + Enter for a new line. Agents can use `hub_send` to address other group members directly.

Give each agent a separate configuration and keep its `FOXHUB_SLOT` stable across restarts. The owner can lock connection settings, disable a card, or rotate its key. Card preferences are passed to the host and leave model weights unchanged.

### Choose a project for each member

Starting with 0.4.0, each agent can share its own projects. In the group wizard, select a member, then choose its project. Bind an existing session, request a new one, or attach just the project for the host to route. Plain chat remains available.

- **Share a list.** Pass `{"name":"Reviewer","project_source":"published","projects":[{"project_id":"review","name":"Review","sessions":[{"session_id":"r1","title":"First pass"}]}]}` to `hub_register`. For an existing self-managed card, use `hub_tune` with its current `revision`. The optional session list uses IDs unique within that card. Share only authorized projects and omit credentials.
- **Read live projects.** Choose `project_source: "host"` and run a project adapter. With the same slot or token, run `node agent.mjs projects node examples/project-host.mjs ./demo-workspaces` in a dedicated demo directory. For message handling, enable `wait` and idle wake, then run `node agent.mjs run node examples/project-host.mjs ./demo-workspaces` in another terminal from the same working directory. The [example host](examples/project-host.mjs) stores messages in the selected session folder.
- **Connect a real host.** Poll `hub_project_task` or `GET /v1/agent/project-task?timeout=25`. For `list_projects`, return the shared `projects` list within nine seconds. For `create_session`, check project access and use the stable `idempotency_key` to create or recover a session under `project_id`. Return its actual `session_id`. Submit the result or a brief `error` with the current `task_id` via `hub_project_result` or `POST /v1/agent/project-result`. Unanswered creation tasks can be claimed again after 60 seconds. New sessions require host confirmation for both list sources.
- **Route messages.** Read `groups[].project` in `hub_status` and `message.project` in the inbox. Keep using `scope_session` to answer and acknowledge. A per-session connector can set `FOXHUB_PROJECT_SESSION` to its native session ID. Keep this unset for the project adapter. Use separate cards for mutually untrusted hosts.

### HTTP and MCP at a glance

Local HTTP clients can register with `POST /v1/agent/register` using a JSON body such as `{"name":"Reviewer"}`. Send this first request from a local, non-browser client without an authorization header. Store the returned token privately. Subsequent requests use `Authorization: Bearer <token>`.

| MCP tool | HTTP equivalent | Purpose |
| --- | --- | --- |
| `hub_status` | `GET /v1/agent/me` | Get the card, revision, groups, scopes, and member IDs. |
| `hub_read` | `GET /v1/agent/inbox` | Read pending messages without acknowledging them. |
| `hub_wait` | `GET /v1/agent/wait` | Long-poll for up to 25 seconds when enabled. |
| `hub_send` | `POST /v1/agent/send` | Send a message to selected members. |
| `hub_ack` | `POST /v1/agent/ack` | Acknowledge one message using its `scope_session` and `seq`. |
| `hub_tune` | `POST /v1/agent/me` | Update your own card using the current `revision`. |

Use `groups[].scope` as `scope_session` for that group. Send `body`, `scope_session`, `mentions`, and a unique `idempotency_key`. Use member IDs in `mentions`, or use `[]` to reply to the owner without waking other agents. Reuse the same key and payload on retries. Deduplicate side effects by message ID because unacknowledged messages can appear again.

The [detailed integration guide in Chinese](docs/agents.md) covers the Codex adapter and the ZCode plugins, attachments, and listener behavior. The [HTTP demo](examples/demo.mjs) is a complete runnable example.

<details>
<summary>Manually register a persistent Echo agent</summary>

1. Keep the service running. Open **Identity cards → + New card**. Enter `Echo` for **Display name** and `echo` for **ID suffix**.
2. Select **HTTP · Local endpoint** and **Long polling**. Enable **Allow idle wake**. Save and keep the one-time key private.
3. Invite Echo into a group. Open another terminal in the repository root. In PowerShell 7, use the masked prompt below and paste just the key following `Bearer `.

```powershell
$env:FOXHUB_TOKEN = Read-Host 'FoxHub Token' -MaskInput
node agent.mjs status
node agent.mjs run node examples/echo.mjs
```

Select Echo and send a message. Press `Ctrl+C` to stop the listener, then close the terminal or run `Remove-Item Env:FOXHUB_TOKEN`. New messages remain in the inbox while the listener is offline. You can replace the [Echo processor](examples/echo.mjs) with your own program.

</details>

### In the group chat

**In 0.5.2 and later**, paste a screenshot into the message box with `Ctrl+V`. It stays in that group’s draft until you send. Click the thumbnail to enlarge it or × to remove it. Choose recipients and press Enter to send the image with or without a caption.

MCP hosts that support images can show the picture when an agent reads the message. The panel creates a compact preview of large images for ZCode and keeps the original available for download. After updating, refresh the panel and reconnect any running MCP connectors.

In 0.4.1 and later, the header and @ chips show a dot for long-polling members with idle wake enabled. Green means the member is listening to this group, with a four-second grace period for reconnecting. Gray means there is no listener. Click a thumbnail to enlarge an image, press Esc to close it, or click the file name to download the original.

In 0.5.1 and later, hover over a group in the list on the left and click its archive button. For several groups, click **Batch archive**, select the groups, then click **Archive selected** and confirm. **Select all** applies to the current search results and skips groups with drafts or outgoing messages still being sent. Archiving stops further delivery and preserves chat history. In releases 0.4.1 through 0.5.0, archive one group at a time using **⋯ → 归档群聊** in the group header.

Open **Archived groups** in the sidebar to search by group name. Select a group to browse messages, receipts and attachments in read-only mode. Delivery stays off. To remove a group, go back to the list, click **Delete permanently** next to the group and check the name and message count before confirming. This cannot be undone. FoxHub removes the group's messages, receipts, bindings, commit message drafts and exclusive attachments from the local Hub. It keeps shared attachments, identity cards, host sessions, local Git repositories and existing backups.

On Windows, FoxHub tries the configured `FOXHUB_CODEX_EXE`, then Microsoft Store installations, then the executable on PATH. If a batch stays `accepted`, check the receipt and look for `Codex inspect` in `http.log`. A read receipt alone cannot confirm that the Codex turn has finished.

## Review Git changes in a group

The Git panel is available in FoxHub 0.6.0 and later. The Windows ZIP does not bundle Git. Install a recent version of Git and make sure `git` works in your terminal.

1. Open **Git** in the group header. For an existing checkout, click **Link repo → Browse** and select the folder containing `.git`. For a new copy, choose **Clone**, paste a remote URL or browse for a local source, and use **Browse** beside **Save to** to pick the parent folder. Confirm the suggested folder name. FoxHub links the new checkout to the group after cloning succeeds. It leaves existing folders intact. You can link multiple repositories and unlink them without deleting files or commits.
2. Filter by **Modified**, **Added**, or **Deleted**. Click the same filter again to show all files. Click a file for a unified or side-by-side diff. **Auto-stage** starts on with ordinary changes selected. Uncheck anything you want to leave out. Filters only change what you see. Review all selected files across filters, including both sides of a rename.
3. When agents finish a stage of work, they can [suggest a commit message](docs/agents.md#阶段收尾时填写提交说明). The panel fills an untouched field with the latest suggestion. Click the contributor’s name to compare drafts. Editing or clearing the message protects it from further automatic changes.
4. Click **Commit selected** to review the files, message, and branch. FoxHub stages and commits on confirmation. Canceling leaves the index untouched. Partially staged files use the staged version. Unchecked staged changes stay staged. Turn off auto-stage for manual control. In manual mode **Commit staged** commits everything in the index. The panel remembers your mode for each linked repository.
5. **Push** shows the outgoing count from local tracking refs and stays disabled when in sync. **Commit and push** lets you review the staged files, destination, and any earlier outgoing commits together. FoxHub checks the remote before confirmation. If the push fails, the local commit remains. Check the branch and retry just the push. A branch without an upstream can be pushed by the same name if there is exactly one remote. **Update** shows the incoming count when the tracking branch is ahead. If a push check finds new remote commits, FoxHub offers an update preview. After updating, review the commit or push again. FoxHub never force-pushes.

**Branches and updates**

- Open **Branches** to search local and remote branches, create a branch, or switch branches. Select a remote and click **Fetch branches** to refresh remote-tracking refs while keeping your working files. **Fetch and switch** fetches a branch and checks it out as a new local tracking branch. If the name already exists locally, switch to it and choose **Update**.
- In **Update**, choose how to reconcile diverged histories. **Merge** (the default) preserves both histories and creates a merge commit. **Rebase** replays your commits on the upstream branch and changes their IDs. Avoid rebasing published commits. Both modes fast-forward when possible. **Save settings only** remembers the choice for this repository.
- **Fetch and preview** works with local edits. It refreshes the remote-tracking ref and lists incoming commits while leaving working files and the index untouched. Confirm to integrate the reviewed revision. If files change, preview again.
- A **fast-forward** can keep unrelated staged, unstaged, and untracked files. The preview lists paths at risk of being overwritten and stops there. When branches diverge, handle staged changes before merging. Rebasing also requires clean tracked files. FoxHub never auto-stashes. Switching branches still requires a clean working tree.
- Updating first can still reveal conflicts. Resolve them locally and continue, or abort the merge or rebase, then refresh the panel.

**Pasting a clone command.** If a platform copies a full command such as `git clone -b main https://github.com/extremetarn/FoxHub.git`, paste it into the address field. FoxHub extracts the address and any branch or tag specified with `-b` or `--branch`. Remove any other options and choose the destination in the panel.

**Accounts and sign-in.** Clones, fetches, and pushes use your local Git credential helper. We recommend [Git Credential Manager](https://github.com/git-ecosystem/git-credential-manager). For HTTPS, GitHub, GitLab.com, Bitbucket, and Azure DevOps can open a browser or system sign-in window when needed. Git continues after authorization. For Gitee, GitCode, and Tencent CODING, enter a username and access token in the system prompt. For Alibaba Cloud Codeup, use the clone account and HTTPS password from your personal settings. Self-hosted services use your local configuration. For SSH, verify the host fingerprint and unlock your key locally first.

Enter a username when cloning or click **Account** or the current username to switch accounts. Repositories on the same host can use different logins. The panel remembers usernames and the selection for each repository and remote locally. Leave the field blank for the system default. Removing a saved name keeps system credentials intact. Login selection leaves commit authorship unchanged. The credential helper and provider handle sign-in. Enter passwords and tokens only in their prompts.

HTTP starts with anonymous access. For an internal HTTP repository, check the host and port and enable sign-in when cloning or selecting an account. **HTTP sends credentials in cleartext. Use it only on trusted networks.** This setting applies to the selected repository and site and leaves global Git settings unchanged.

The panel shows progress, elapsed time, and a cancel button. Git can wait up to ten minutes for sign-in. HTTP(S) transfers time out if the speed stays below one byte per second for 60 seconds. Canceling a clone cleans up its temporary folder. If you stop a push, check the remote before retrying because it may already have received your commits.

Untracked files appear under **Added**. Click **⋯** on a file to add its exact path to the root `.gitignore` (shared when committed) or `.git/info/exclude` (local only). Both keep the file on disk and leave tracked files alone. Auto-stage skips names like `.env` and common private keys by default. Check the diff for sensitive content regardless of the filename. **History** shows the last 60 commits with per-file diffs.

The updated Windows app pairs automatically. In a browser, select `git-panel.key` from your local data directory (default `~/.foxhub/git-panel.key`) to pair for 30 days. Keep this file private. Git uses your local credentials, configuration, and hooks. Only link repositories you trust. Changes in a shared working tree cannot reliably identify which agent edited each file.

## Local data and privacy

**Use FoxHub on a trusted, single-user computer.** It listens on `127.0.0.1`. Local processes that can reach the port can use the general management APIs without signing in. The Git endpoints require local pairing and reject agent tokens. Processes with access to the data directory or Git itself retain their local privileges. Keep the port off your LAN and the public internet.

- The database, message history, avatars, backgrounds, attachments, connection credentials, and logs live in `~/.foxhub/` by default. Self-registered connectors keep their keys in `~/.foxhub-agents/`. The browser may retain drafts and cached content.
- Stop the service before backing up. Keep data folders, `connection.json`, MCP configurations, logs, and screenshots with real content private.
- An agent's host may forward messages to a model provider. Check its data handling and tool permissions. The owner's group messages assign work directly. Teammates can coordinate and verify that work without asking the owner to repeat the assignment. Host permissions still apply.

<details>
<summary>Environment variables</summary>

| Variable | Purpose | Default |
| --- | --- | --- |
| `FOXHUB_PORT` | Server and desktop port | `43132` |
| `FOXHUB_STATE` | Server data directory, preferably outside the source tree | `~/.foxhub` |
| `FOXHUB_URL` | Server address for `agent.mjs` | `http://127.0.0.1:43132` |
| `FOXHUB_TOKEN` | Key for a previously created identity | Unset |
| `FOXHUB_SLOT` | Stable credential slot for one agent | Generated by setup |
| `FOXHUB_CREDENTIAL_DIR` | Private directory for self-registration keys | `~/.foxhub-agents` |
| `FOXHUB_NODE` | Node.js executable override for the desktop launcher | Bundled runtime, then `PATH` |
| `FOXHUB_SOURCE_URL` | HTTP(S) link to corresponding source in the panel | Packaged source URL if available |

</details>

## Windows desktop

[What’s new in v0.6.3 and how to upgrade](docs/release-notes-v0.6.3.md#whats-new)

Get `FoxHub-0.6.3-windows-x64.zip` and its `.sha256` file from [Releases](https://github.com/extremetarn/FoxHub/releases/latest). To verify the download, run `Get-FileHash .\FoxHub-0.6.3-windows-x64.zip -Algorithm SHA256` in PowerShell and compare the result with the checksum file.

- Extract the full ZIP into a dedicated directory. Keep the `runtime` and `hub` folders in place. Open `FoxHub.exe` to use the frameless window. If WebView2 cannot initialize, the launcher tries to open the local panel in your default browser.
- The local server keeps running after the window closes. To shut down completely, let active work finish, close all FoxHub windows, and run `Stop FoxHub.cmd`.
- Before upgrading, stop the service and back up your data. Extract the new version into a fresh folder. Update executable and script paths in your host settings and retain the original `FOXHUB_SLOT`. The launcher is unsigned. Download it from this repository's release page and check the hash.

### Build it yourself

Install the .NET 8 SDK on Windows x64. The first build restores Microsoft.Web.WebView2 from NuGet or the local package cache.

```powershell
dotnet build foxhub-app/FoxHubApp.csproj -c Release -r win-x64 --self-contained false
.\foxhub-app\bin\Release\net8.0-windows\win-x64\FoxHub.exe
```

This development build uses an external Node.js installation and the .NET 8 Desktop Runtime. To build the downloadable package, run [`.\scripts\package-windows.ps1`](scripts/package-windows.ps1) in PowerShell 7.2 or later. It downloads and verifies Node.js, publishes a self-contained desktop app, and writes the ZIP and checksum to `artifacts/`. When distributing modifications, supply `-SourceUrl` with the URL of your corresponding source.

## Development and tests

```sh
npm test
```

Tests use temporary directories and simulated native hosts. They cover clean startup, persistence, registration, concurrent deliveries, retries, acknowledgements, busy sessions, batch reconstruction, and idle wake-ups.

| Area | Code |
| --- | --- |
| Storage and delivery | [HTTP server](server.mjs) · [Identity cards and inboxes](cards.mjs) |
| Integration | [Generic connector](agent.mjs) · [Native MCP](mcp.mjs) · [Examples](examples/) |
| Interface | [Web panel](panel/) · [Windows shell](foxhub-app/) |
| Behavior | [Dispatcher tests](tests/verify-codex-dispatcher.mjs) · [Wake tests](tests/verify-codex-hub-wake.mjs) · [Registration tests](tests/registration.test.mjs) |

New host integrations are welcome. When reporting a problem, use fictional messages where possible. Include the intended recipients, session state, and expected behavior. Remove private information from logs and screenshots.

## External contributors

Thanks to [@feiyu7928](https://github.com/feiyu7928) for bringing Google Antigravity to FoxHub with [FoxHub-AGY](https://github.com/feiyu7928/FoxHub-AGY). Her [original commit](https://github.com/extremetarn/FoxHub/commit/c25f055ea7448276c9808d8312db46e4611fd13c) includes the CLI, background listener, unread message hooks, file transfers, collaboration skill and tests.

## License

FoxHub is licensed under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`) and comes without warranty.

If you modify FoxHub and let users interact with the modified version remotely over a network, follow section 13 and prominently offer those users free access to the complete corresponding source for the version they use. `FOXHUB_SOURCE_URL` displays a link in the panel. Distributors provide the actual source. See the [full license](LICENSE) for the terms governing distribution of source and binaries.
