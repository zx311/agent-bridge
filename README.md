# Local Agent Bridge

**English** | [中文](README.zh-CN.md)

> Let **Google Antigravity** and **OpenAI Codex** work together like teammates on Windows.

Ask in plain language from either client, and it automatically delegates the task to the other side—reusing the official subscriptions you are already signed into locally.

## 🤝 What It Can Do

| Direction | Common Tasks | Safety Boundaries |
| :--- | :--- | :--- |
| **Antigravity → Codex** | Q&A, code analysis, design proposals, code/doc reviews; built-in `sub-codex` for independent blind reviews; code edits and tests after your explicit approval. | Read-only by default. Edits and tests require your explicit approval and run in an isolated copy first unless you allow editing the project directly. |
| **Codex → Antigravity** | Q&A, code analysis, architecture design, cross-reviews; code edits and targeted verification after your explicit approval. | Read-only by default. Automatically blocks `.env*`, private keys, credentials, and any path outside the current project directory. Edits and verification require your explicit approval and run in an isolated copy first unless you allow editing the project directly. |

## 💬 Example Prompts

Just ask naturally in chat:

### Code & Testing

- "Ask Codex to inspect the login auth flow in this project for concurrency issues and suggest a minimal fix."
- "Ask agy to add input validation to `src/router.ts` and run the related unit tests."
- "Send `sub-codex` to do an independent blind review of the files I just changed, focusing on edge cases and regression risks."

### Splitting Work Across Agents

- "Keep the frontend UI and interactions in agy, and delegate the backend API changes and unit tests to Codex."
- "Implement the core logic according to the plan first, then send `sub-codex` for an independent review so we can fix any issues together."
- "Ask agy to evaluate how `src/router.ts` is split up, then hand the conclusions to Codex to implement the refactor."

### Non-Code Tasks

- "Ask agy to review this API design doc and flag any missing error or edge cases."
- "Have Codex review this requirements spec and point out contradictions or ambiguous parts."
- "Ask Codex to compare these two technical approaches and give a clear recommendation."
- "Ask agy to polish these release notes so everyday users can read them easily."

### Sessions & Dashboard

- "Open the Bridge dashboard."
- "Reset the Codex delegated session for this project and start a fresh conversation."
- "Ask Codex for a one-off review with high reasoning effort without affecting this project's ongoing session."

## ✨ Key Features

- **Conversation-Bound Follow-Ups**: Repeated delegations in the same conversation/project stay bound to the same target session so context carries over automatically (with recent Git change summaries when available). Reset anytime or run one-off questions without touching the binding.
- **Direct Local Project Reads**: Only the task and relevant paths are sent—the other agent reads local project files on demand instead of stuffing large file contents into the prompt, saving context.
- **Background Long-Task Handling**: Heavy reviews or implementations run in the background in bounded steps so client timeouts won't interrupt or duplicate work.
- **Clean Context Isolation**: Private global prompts and plugins are never leaked across clients. New sessions only pass project instruction file paths (such as `AGENTS.md` or `GEMINI.md`) to read on demand, while cross-project preferences live separately in the dashboard.
- **Zero-Dependency Setup**: Requires only Node.js `>= 22.14.0`—no `npm install`, just two commands to check your environment and configure both clients.
- **Local Dashboard**: Browse full cross-agent delegation transcripts, model and context usage, switch default models and reasoning effort, and manage session bindings visually.

![Delegated Sub-Conversations Dashboard](public/dashboard-transcripts-en.png)

## 🚀 Quick Start

### 1. Prerequisites

- **OS**: Windows 10 / 11
- **Node.js**: `22.14.0` or later
- **Official CLIs**: Official **Codex CLI** (signed in with ChatGPT) and/or **Antigravity CLI (`agy`)** installed and logged in
- **Git (optional)**: Adds automatic change summaries to follow-up turns; everything works fine without it

### 2. Download & Install

Download the latest Windows ZIP from [GitHub Releases](https://github.com/zx311/agent-bridge/releases/latest) and extract it. Open PowerShell in the extracted folder and run:

```powershell
node setup.mjs doctor
node setup.mjs init
```

Once the check passes, **reopen Codex and Antigravity** and you are ready to go.

> Configuration and session data are stored in `%LOCALAPPDATA%\LocalAgentBridge\config.local.json`. Setup pins your current Node 22+ executable path automatically, so switching Node versions later with tools like `nvm` won't break either client.

## 🖥️ Local Dashboard

The first time you delegate a task, Bridge returns a local dashboard link. You can also say "Open the Bridge dashboard" in chat at any time.

| Tab | What You Can Do |
| :--- | :--- |
| **Delegations** | View full cross-agent transcripts, models used, reasoning effort, and context usage. |
| **Settings** | Switch default models and reasoning effort, configure dashboard launch behavior, and edit cross-project preferences. |
| **Sessions** | Inspect project session bindings and reset a project's delegated context in one click. |
| **Environment & Version** | Check your Bridge version, look for updates, inspect dependencies, and clear stale locks. |
| **Logs** | View run timestamps and statuses (metadata only—**prompts and replies are never saved**). |

## 🔒 Privacy & Security

- **Local-Only**: Both the bridge server and dashboard run strictly on `127.0.0.1` and never upload your conversation data.
- **No Credential Access**: Never reads or forwards `OPENAI_API_KEY`, `GOOGLE_API_KEY`, or other API key environment variables, and never copies account credentials.
- **Path & Secret Protection**: Restricts access to the current project directory and blocks `.env*`, `.git`, private keys, and credential files.
- **No Transcript Bodies Stored**: Local logs and state files keep metadata only, never your prompt text or model responses.

## 🔄 Update, Rollback & Uninstall

You can check for updates and copy the upgrade command from **Settings → Environment & Version** in the dashboard, or run these commands in PowerShell (close Codex, Antigravity, and any standalone dashboard before updating or rolling back):

```powershell
$bridge = Join-Path $env:LOCALAPPDATA 'LocalAgentBridge\install\launcher.mjs'

# Check current version / check for updates
node --experimental-strip-types $bridge setup version
node --experimental-strip-types $bridge setup update

# Install update (verifies release signature; reopen both clients afterward)
node --experimental-strip-types $bridge setup update --apply

# Roll back to the previous version
node --experimental-strip-types $bridge setup rollback

# Uninstall both client integrations
node --experimental-strip-types $bridge setup uninstall

# Open the dashboard manually
node --experimental-strip-types $bridge dashboard
```

## ❓ FAQ

**1. The dashboard says disconnected after I start a new chat.**  
The dashboard shuts down with the previous chat session. Just say "Open the Bridge dashboard" in your new chat, or launch it manually in PowerShell:

```powershell
$bridge = Join-Path $env:LOCALAPPDATA 'LocalAgentBridge\install\launcher.mjs'
node --experimental-strip-types $bridge dashboard
```

(If you installed from source, run `node dashboard.mjs` inside the repository folder.)

**2. Codex hits sandbox or permission errors when editing files on Windows.**  
This usually happens when the project folder is not owned by your current Windows user. Run PowerShell as Administrator to restore ownership and reset inherited permissions:

```powershell
icacls "<project-dir>" /setowner "<your-username>" /T /C
icacls "<project-dir>" /reset /T /C
```

**3. How do I set up a dedicated directory for Codex `app-server`?**  
The default setup works for most users. If you want an isolated directory for `app-server`, click **Configure isolated home & sign in** in the dashboard Settings, or run `node setup.mjs app-server` and follow the prompts.

## 🛠️ Development & Running from Source

Install from source, open the dashboard, or run the full offline test suite (fully mocked locally, **0 model quota**):

```powershell
node setup.mjs init
node dashboard.mjs
npm test
```

## 📄 License

Licensed under the [MIT License](LICENSE).
