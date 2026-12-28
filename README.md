# Open Brain Setup

Give your AI assistants a private memory that you own. Claude and ChatGPT can both save to it and search it, so you stop repeating yourself.

You don't need any technical knowledge. You paste one message into Claude or ChatGPT, and the AI walks you through the setup step by step.

## How to start

1. Open **[MASTER-PROMPT.md](MASTER-PROMPT.md)** and click the **Copy raw file** button (two overlapping squares, near the top right).
2. Paste it into a new chat in [Claude](https://claude.ai) or [ChatGPT](https://chatgpt.com), on a computer.
3. Send it, and follow the steps.

You can stop at any point. To pick up again, paste the prompt into a chat and add "Continue from Step 5" (or whichever step you reached).

## What you need

- A computer with a web browser. There is nothing to install.
- A free [Supabase](https://supabase.com) account, which holds your database.
- An [OpenRouter](https://openrouter.ai) account with about $5 of credit, which pays for reading and tagging your notes.
- A password manager, or another safe place for passwords.
- Claude on any plan, or a ChatGPT plan that lets you add a custom MCP server. The guide checks this first.

## What you get

- **Short notes** you can search by meaning or by exact words
- **Long documents**, such as meeting notes, which a daily job turns into short notes
- **Nine tools** for your AI: search, list, load, statistics, briefing, save, change, remove, and store a document
- **Labels** that keep important notes fresh and let old ones fade
- **A weekly health check** that suggests clean-ups
- **A history** of notes changed or removed through your AI

## Keep it safe

Your access key and connector address work like passwords: anyone who has them can read and change your brain. Never share them, and never paste them into a chat. The guide shows you where to keep them and how to replace them.

## What's in this repository

| File | What it is |
|---|---|
| [MASTER-PROMPT.md](MASTER-PROMPT.md) | The message you paste into your AI |
| [code/1-database-setup.sql](code/1-database-setup.sql) | Creates the database |
| [code/2-open-brain-mcp.ts](code/2-open-brain-mcp.ts) | The main server your AI connects to |
| [code/3-promote-sources.ts](code/3-promote-sources.ts) | The daily document job |
| [code/4-daily-job.sql](code/4-daily-job.sql) | Schedules the daily job |

The guide tells you when to use each file.

## Credit

Open Brain was created by Nate Jones ([original guide](https://promptkit.natebjones.com/20260224_uq1_guide_main)). This version builds on his design with document storage, memory labels, version history, a daily document job, a weekly health check and a setup that runs entirely in the browser.
