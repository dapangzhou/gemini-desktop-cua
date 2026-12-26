# gemini-desktop-cua

<p align="center">
  <strong>Drive the official Windows Gemini Desktop app (Task Mode) via <code>cua-driver</code> — with high-fidelity Markdown readback, multi-attachment uploads, and zero-quota-waste task offloading.</strong>
</p>

<p align="center">
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/dapangzhou/gemini-desktop-cua/releases">Releases</a> ·
  <a href="./LICENSE">MIT License</a>
</p>

---

## Overview

`gemini-desktop-cua` is an **Antigravity Plugin & multi-agent Skill bundle** for **Windows 10 / Windows 11** that turns your locally logged-in official **Gemini Desktop (`Gemini.exe`)** into an automated, verifiable deep-task worker — **no `GEMINI_API_KEY` required**.

It ships two complementary skills plus an optional `model_decision` routing rule:

| Component | Engine | Best For | Key Guardrails |
| :--- | :--- | :--- | :--- |
| **`skills/gemini-desktop-cua`** (v2.3.0) | Node.js + `cua-driver` | Deep research, long-form reports (20k–30k+ chars), multi-file `--context` & `--attach`, sync `ask` and async `dispatch/watch` | Auto tray wake, upsell dialog self-heal, UIA auto-expansion (up to 12k nodes), clipboard anti-collision cross-check, LF/CRLF safe restore, secret-file blocking |
| **`skills/gemini-desktop-offload`** | PowerShell 5.1 + UIA | Offloading boilerplate, batch data cleaning, and well-scoped scripts to local Gemini Desktop to save Antigravity quota | Structured JSON spec, write-path allowlist / read-only guard, placeholder blocker, local syntax/test quality gates, max 1 targeted auto-retry |
| **`rules/gemini-desktop-offload.md`** | Conditional Rule (`model_decision`) | On-demand offload triage only when the user explicitly requests quota-saving delegation | Zero noise during normal coding; never auto-approves client permission popups |

---

## Architecture

```mermaid
flowchart LR
    A["Coding Agent / CLI<br/>(Antigravity, Claude Code, Codex)"] --> B["gemini_cua.mjs v2.3.0<br/>(--prompt-file - / --context / --attach)"]
    B --> C["cua-driver<br/>(UIA + Focus + Clipboard)"]
    C --> D["Gemini.exe (Task Mode)<br/>Neon / Helium / Carbon"]
    D --> E["High-Fidelity Readback<br/>Scroll → Focus Return Copy →<br/>UIA Cross-Check → Safe Restore"]
    E --> F["JSON Output / Auto-Save (>8000 chars)<br/>%LOCALAPPDATA%\\gemini-desktop-cua\\outputs\\"]
```

---

## Highlights (v2.3.0)

- **Windows 10 & 11 Ready**: Does not depend on Win11-only local folder mounting for `gemini-desktop-cua`.
- **Dual Input Channels**:
  - `--context <file|dir>` safely packs text/code into the prompt (automatically excluding symlinks, binaries, `node_modules`/`.git`, and secrets like `.env*`, `*.pem`, `*.key`, `id_rsa`, `credentials.json`).
  - `--attach <file>` (repeatable) automates Gemini's `+ → Upload file` Win32 dialog across child PIDs, ignores `DropDown` buttons, waits for attachment chips (`close <filename>`) and `ProgressBar` completion before sending, and auto-cancels lingering modal dialogs on errors.
- **Multi-Line & PowerShell 5.1 Safe**: Supports `--prompt-file <path>` and `--prompt-file -` (`stdin` with automatic UTF-8 BOM stripping). Long/multi-line prompts use atomic clipboard paste (`Ctrl+A → Ctrl+V`) with child `Text` node verification.
- **High-Fidelity Markdown Readback & Clipboard Safety**:
  - Focuses the window, scrolls to bottom, triggers the latest `Copy` button via UIA-focused `Return` key (immune to sticky input-bar coordinate occlusion), and polls clipboard asynchronously up to 2.6s.
  - **Concurrency Anti-Collision (`isClipboardMatchingUiaReply`)**: Cross-checks clipboard text against the UIA-extracted reply (length ratio + 4-point probes) so concurrent `Ctrl+C` actions in other windows never hijack the reply or overwrite the user's new clipboard item.
  - **Safe Restore (`restoreClipboardSafe`)**: Retries up to 4 times with LF/CRLF-normalized read-back verification and reports granular `clipboardState`.
- **Self-Healing Lifecycle**:
  - Auto-wakes `Gemini.exe` hidden in the Windows system tray when `--allow-foreground` is set.
  - Auto-dismisses subscription upsell modals (e.g., locked `Carbon` tier on Pro accounts) without touching the window close button.
  - Auto-expands UIA snapshots up to 12,000 elements when `truncated=true` on 20k–30k char reports.
  - Auto-clears leftover attachment chips on `/app` blank home when starting `--chat new`.
  - Auto-saves replies exceeding 8,000 chars to `%LOCALAPPDATA%\gemini-desktop-cua\outputs\<task_id>.md`.

---

## Prerequisites

1. **Windows 10 / Windows 11** with the official **Gemini Desktop client** (`Gemini.exe`, Chinese UI supported out of the box) installed and signed in.
2. **Node.js 20+** (for `gemini_cua.mjs`).
3. **`cua-driver`** installed (`%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe` or on `PATH`).

---

## Installation

Clone the repository and run `install.ps1`:

```powershell
git clone https://github.com/dapangzhou/gemini-desktop-cua.git
cd gemini-desktop-cua

# Default: install both skills into %USERPROFILE%\.gemini\config\skills\
# plus the on-demand model_decision rule into %USERPROFILE%\.gemini\config\rules\
powershell.exe -NoProfile -File .\install.ps1

# Or install as an Antigravity Plugin bundle:
powershell.exe -NoProfile -File .\install.ps1 -Mode plugin

# Or install skills only for Claude Code:
powershell.exe -NoProfile -File .\install.ps1 -Mode claude

# Skip installing the offload rule:
powershell.exe -NoProfile -File .\install.ps1 -SkipRule

# Uninstall cleanly:
powershell.exe -NoProfile -File .\install.ps1 -Uninstall
```

---

## Quick Start (`gemini-desktop-cua`)

```powershell
$script = "$env:USERPROFILE\.gemini\config\skills\gemini-desktop-cua\scripts\gemini_cua.mjs"

# 1. Health check (auto-wakes tray window if --allow-foreground is passed)
node $script check --allow-foreground --json

# 2. Synchronous deep task (new chat + Task Mode + Neon + 600s timeout)
node $script ask --allow-foreground `
  --prompt "Analyze architectural bottlenecks and propose a prioritized refactor plan" `
  --context "E:\project\src" `
  --out "E:\project\review.md" --json

# 3. Multi-line prompt via stdin in PowerShell 5.1 (always set UTF-8 without BOM)
$OutputEncoding = [Text.UTF8Encoding]::new($false)
Get-Content "E:\prompt.txt" -Raw -Encoding UTF8 | node $script ask --allow-foreground --prompt-file - --json

# 4. Multiple local attachments (CSV / PDF / TXT / images)
node $script ask --allow-foreground `
  --attach "E:\docs\report.pdf" `
  --attach "E:\docs\metrics.csv" `
  --prompt "Cross-check key metrics and risks across both files" --json

# 5. Asynchronous workflow for 3–10 minute deep research tasks
node $script dispatch --allow-foreground --model Neon --prompt-file "E:\deep_prompt.txt" --json
node $script status --json
node $script watch --allow-foreground --task-id "<task_id>" --timeout 600 --json

# 6. Follow-up inside the current long conversation
node $script ask --chat current --mode keep --allow-foreground --prompt "Expand section 2 into an executive table" --json

# 7. Temporary chat (no history) or pure UIA readback (never touches clipboard)
node $script ask --chat temp --mode chat --allow-foreground --prompt "Summarize HTTP/3 in 3 sentences" --json
node $script read --no-copy --json
```

---

## Exit Codes & Safety Red Lines

| Exit Code | Event | Meaning / Action |
| :---: | :--- | :--- |
| `0` | `DONE` / `DISPATCHED` / `CHECK_OK` / `READ_OK` | Success |
| `20` | `APPROVAL_NEEDED` | Client permission/approval popup detected. **Never auto-approved** — let the human review it, then resume with `watch`. |
| `124` | `TIMEOUT` | Wait timed out. Resume with `watch`; never blindly re-send. |
| `1` | `BUSY` / `ERROR` | Active lock or runtime error. Inspect via `status` or `check`. |

---

## Verification Baseline (v2.3.0)

Stress-tested end-to-end on Windows 11 with official Gemini Desktop (`v2.3.0`):

- **7-Step Extreme Cold-Start Suite (6m 46s)**: Started from a dual-fault state (lingering subscription upsell dialog + window hidden in system tray with 0 visible windows) → auto-woke from tray → auto-dismissed upsell modal → uploaded 3 attachments (`CSV` + `JSON` + `TXT`) with zero timeout fallbacks → packed 2 context files via `--context` and multi-line prompt via `stdin` → streamed **29,305 chars / 345 lines** via `copy_button_markdown` (5 Markdown tables, 2 Mermaid diagrams, Python + YAML blocks) with auto-save (>8,000 chars) and `clipboardState: "restored"` → verified 1,055-node `check` auto-expansion → completed in-thread `--chat current` follow-up (2,128 chars), `--chat temp` temporary chat, and `Neon ↔ Helium` bidirectional model switching.
- **Standalone Self-Heal & Clipboard Suite (30s)**: Verified multi-line LF clipboard restore (`lfNormalizedIntact: true`), tray auto-wake from 0 visible windows, entry-level upsell dialog dismissal, and clipboard anti-collision rejection of foreign concurrent `Ctrl+C` text.

---

## License

[MIT](./LICENSE) © 2026 [dapangzhou](https://github.com/dapangzhou)
