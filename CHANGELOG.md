# Changelog

All notable changes to `gemini-desktop-cua` are documented in this file.

## [2.3.0] - 2026-12-26

### Added
- **System Tray Auto-Wake**: Automatically locates and invokes `%LOCALAPPDATA%\Google\Gemini\app-*\Gemini.exe` when `--allow-foreground` is enabled and the window is hidden in the system tray (`list_windows` returns empty).
- **Entry-Level Subscription Upsell Self-Healing**: Detects leftover upgrade dialogs (`model-upsell-sheet-title`, e.g., clicking `Carbon` on a Pro tier) during `check`, `ask`, and `dispatch`, and automatically clicks "Not now / 以后再说" while strictly avoiding the window close button.
- **Granular Clipboard Telemetry (`clipboardState`)**: Reports `restored`, `no_text_to_restore`, `restore_failed`, `skipped_no_copy`, or `fallback_uia_tree` alongside the backward-compatible `clipboardRestored` boolean.
- **`--prompt-file -` (`stdin`) Support**: Reads multi-line UTF-8 prompts cleanly from `stdin` with automatic UTF-8 BOM (`\uFEFF`) stripping and symlink/secret-file guards.
- **Bundled `gemini-desktop-offload` Suite**: Includes the companion offloading skill, prompt templates, PowerShell quality-gate runner, and `model_decision` triage rule, plus `install.ps1` and GitHub Actions CI.

### Fixed
- **LF/CRLF Clipboard Verification**: Normalized line endings in `restoreClipboardSafe` so restoring multi-line `\n` code snippets no longer fails verification against Windows `\r\n` clipboard readback.
- **Long-Page Sampling**: Raised initial `maxElements` to `1000` in `ensureModelSelected` and `ask` entry snapshots to cut redundant truncation retries on 1,000+ element conversations.

## [2.2.2] - 2026-12-26

### Fixed
- Automatically dismisses subscription upsell modals triggered inside `ensureModelSelected` and emits a clear actionable error message instead of locking the main UI.

## [2.2.1] - 2026-12-26

### Added
- **Clipboard Concurrency Anti-Collision (`isClipboardMatchingUiaReply`)**: Cross-checks candidate clipboard text against the UIA-extracted reply (length ratio + 4-point text probes) so concurrent user `Ctrl+C` actions during multi-minute runs never hijack the returned reply or overwrite the user's new clipboard entry.

## [2.2.0] - 2026-12-26

### Fixed
- **Multi-Attachment Reliability (`--attach`)**:
  - Detects Win32 Open dialogs spawned under separate Chromium/Electron child PIDs.
  - Excludes ComboBox `DropDown` arrows and targets the real `Open` (`id=1`) confirmation button.
  - Replaces unsupported Win32 `set_value` (`option_not_found`) with atomic clipboard paste + safe restore.
  - Recognizes `Button "close <filename>"` attachment chips and waits for `ProgressBar "正在加载附件"` to disappear before sending (eliminating 10-second blind timeouts).
  - Auto-clears leftover attachment chips on `/app` blank home when running `--chat new`.
  - Best-effort cancels lingering modal dialogs on failure so the main window never stays disabled.

## [2.1.1] - 2026-12-26

### Added
- **UIA Snapshot Auto-Expansion**: Automatically re-fetches up to 12,000 elements when `snap.truncated` is true on 20k–30k char reports.
- Exposed `totalElements` and `truncated` in `check --json`.
- Added retry + read-back verification (`restoreClipboardSafe`) for clipboard restoration.
- Enhanced `--no-copy` UIA fallback for `HeaderItem` and `Custom` containers.

## [2.1.0] - 2026-12-26

### Fixed
- **Multi-Line / Long Prompt Input**: Atomic clipboard paste (`Ctrl+A` → `Ctrl+V`) with child `Text` node + `Send` button cross-verification, eliminating false readback mismatches on Chromium `contenteditable` editors.
- **High-Fidelity Markdown Readback**: Scrolls to bottom, focuses the window, triggers the last `Copy` button via UIA-focused `Return` key (bypassing sticky input bar occlusion), and polls clipboard asynchronously up to 2.6s.

## [2.0.0] - 2026-12-25

### Added
- Initial `cua-driver` based Windows 10/11 automation engine (`gemini_cua.mjs`) supporting Task Mode, Neon/Carbon/Helium model locking, `--context` safe packing, `--attach` uploads, sync `ask`, async `dispatch/watch/status/clear`, and `>8000` char auto-save.
