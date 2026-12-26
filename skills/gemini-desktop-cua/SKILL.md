---
name: gemini-desktop-cua
description: >-
  在 Windows 10 / Windows 11 上通过本机 cua-driver 控制官方中文版 Gemini 桌面客户端（Gemini.exe），
  默认使用「新开常规对话 + 任务模式 + 锁定 Neon 模型」（支持自动切换 Helium / Neon / Carbon），
  支持文本上下文安全打包与本地附件上传双通道、同步长等待（600s + 心跳）与异步派发续监、
  原生 Markdown 高保真复制读回（自动备份还原剪贴板）及超长报告自动落盘。
  触发词：gemini-desktop-cua、用反重力控制 Gemini、控制桌面端 Gemini、让桌面 Gemini 做深度任务、调用本地 Gemini 桌面版。
---

# Gemini 桌面端深度任务 CUA 指南（gemini-desktop-cua v2.3.0）

本技能通过本机已安装的 `cua-driver` 与同目录脚本 [gemini_cua.mjs](./scripts/gemini_cua.mjs)，在 Windows 10 / Windows 11 上驱动官方中文版 `Gemini.exe` 的**任务模式（Task Mode）**，无需 `GEMINI_API_KEY`，也不依赖 Win11 专属的本地文件夹挂载功能。

## 默认策略与可靠性机制（v2.3.0）

- **托盘隐藏自动唤起**：若用户此前点了窗口右上角 `X` 将 `Gemini.exe` 隐藏至系统托盘（`list_windows` 为空），只要带上 `--allow-foreground`，脚本会自动定位本机最新 `%LOCALAPPDATA%\Google\Gemini\app-*\Gemini.exe` 单实例唤起并等待窗口就绪，无需人工手动重开。
- **默认界面与自动清场**：`--chat new --mode task`（新开常规对话 + 任务模式）。入口层若检测到残留订阅升级弹窗（`hasUpsellDialog=true`）会自动点击「以后再说」自愈（严格避开标题栏关闭键）；随后结合 `Edit.value`、输入区子 `Text` 节点、附件芯片数与「发送」按钮状态综合判定是否为空白首页；若存在历史回复、残留草稿或残留附件则强制点「发起新对话」并逐个点掉残留附件 `close` 芯片彻底清场。
- **多行长提示词原子写入**：超过 300 字或包含换行的提示词，在 `--allow-foreground` 下自动采用「备份原剪贴板 → 聚焦全选清空 → `Ctrl+V` 原子粘贴 → 退避重试并回读核验还原剪贴板」，再结合输入框子节点与「发送」按钮交叉校验，不丢换行、不误触发回车提交。
- **超长页面 UIA 自动扩容**：`readWindowSnapshot` 检测到 `truncated=true` 时自动按实际总节点数扩容重拉（上限 12,000 节点），确保 2 万～3 万字超长报告在 `check`、`watch`、`read` 期间绝不截断底部的模式选择器、「停止回答」或「复制」按钮。
- **默认模型与订阅升级弹窗防护**：`--model Neon`（更深入的分析），若客户端当前不是目标模型会自动展开模式选择器切换并复核；支持手动传 `--model Carbon`（代码和复杂工作）或 `--model Helium`（日常帮助）。若目标模型未在当前账号订阅中解锁（如 Pro 账号点击 `Carbon` 弹出 `model-upsell-sheet-title` 升级拦截框），脚本会自动点击「以后再说 / Not now」优雅关闭弹窗（严格避开窗口标题栏关闭按钮），返回清晰错误且绝不锁死主界面。
- **原生 Markdown 高保真读回与剪贴板保护**：
  - 任务完成后自动**短暂前置聚焦 → 如有「滚动至底部」先滚底 → 备份原剪贴板 → 优先通过 UIA 焦点 + `Return` 键触发「复制」（彻底规避底部输入栏浮层坐标遮挡）→ 以 200ms 间隔轮询等待 Chromium 异步写入（最长 2.6s）**；
  - **并发剪贴板防串台校验（`isClipboardMatchingUiaReply`）**：读出剪贴板候选文本后，强制与 UIA 树直读正文比对**长度比例**与**头 / 1/3 / 2/3 / 尾 4 点特征片段**；若用户在长任务期间于其他窗口并发按 `Ctrl+C` 混入无关文本，绝不误认成回答，同时自动更新还原目标以保留用户最新复制内容，再重触复制或安全降级到 UIA 直读；
  - 还原原剪贴板采用 **`restoreClipboardSafe`**（最多 4 次退避重试 + **LF/CRLF 归一化** `clipboard_read` 核验），并同时返回 `clipboardRestored`（布尔）与 `clipboardState`（`restored` / `no_text_to_restore` / `restore_failed` / `skipped_no_copy` / `fallback_uia_tree`），彻底消除多行文本换行符差异导致的误判重试与 Windows 剪贴板句柄锁竞态；
  - 如复制失败或传入 `--no-copy`，自动降级到支持表格换行与标题分段的纯 UIA 树直读（绝不触碰剪贴板）。
- **本地多附件上传（`--attach`，可重复）**：自动识别 Gemini 独立子进程弹出的系统「打开」对话框，跳过下拉框小箭头（`DropDown`）锁定确认按钮（`打开(O)`），跳过会报 `option_not_found` 的 Win32 `set_value` 直接采用原子剪贴板粘贴填路径并核验还原剪贴板；挂载后精准识别 `close <文件名>` 芯片并等待 `ProgressBar "正在加载附件"` 消失才放行发送，彻底消除 10 秒无效空等并防止大文件抢跑；异常时自动点击「取消」关闭模态弹窗，绝不锁死主窗口。
- **超长自动落盘**：支持 `--out <路径>` 显式存盘；未指定 `--out` 且回复 > 8000 字时，自动将完整 Markdown 存到 `%LOCALAPPDATA%\gemini-desktop-cua\outputs\<task_id>.md` 并返回文件路径与预览。

## 常用命令

```powershell
$script = "$env:USERPROFILE\.gemini\config\skills\gemini-desktop-cua\scripts\gemini_cua.mjs"
```

### 1. 只读体检（推荐先跑）
```powershell
# 纯后台只读体检（返回 model、totalElements、truncated、active_task 等）
node $script check --json

# 若窗口被完全遮挡（degraded=true），追加 --allow-foreground 短暂刷新实时状态后立即归还焦点
node $script check --allow-foreground --json
```

### 2. 深度任务同步执行（默认新开对话 + 任务模式 + Neon + 600s 超时）
```powershell
# 标准深度分析（Neon）
node $script ask --allow-foreground --prompt "深度分析这份方案的架构瓶颈并给出可执行重构清单" --context "E:\project\src" --out "E:\project\gemini_review.md" --json

# 多行长提示词或含引号/$变量时，优先走 --prompt-file（或传 - 从 stdin 管道读取；PS 5.1 需设无 BOM UTF-8 $OutputEncoding）
node $script ask --model Carbon --allow-foreground --prompt-file "E:\prompt.txt" --context "E:\project\core.py" --json
$OutputEncoding = [Text.UTF8Encoding]::new($false)
Get-Content "E:\prompt.txt" -Raw -Encoding UTF8 | node $script ask --allow-foreground --prompt-file - --json

# 上传单个或多个本地附件（PDF / Excel / CSV / TXT / 图片，走「+ 上传文件」）
node $script ask --allow-foreground --attach "E:\docs\report.pdf" --attach "E:\docs\data.csv" --prompt "交叉提炼两份附件的核心指标和风险点" --json

# 在当前任务对话内继续深入追问
node $script ask --chat current --mode keep --allow-foreground --prompt "把第 2 点展开成具体实施步骤" --json

# 轻查询临时对话（不留历史记录）
node $script ask --chat temp --mode chat --allow-foreground --prompt "用三句话解释 HTTP/3" --json
```

### 3. 异步派发与续监（适合 3~10 分钟长任务）
```powershell
# 1) 派发后立即返回 task_id 并写入任务锁
node $script dispatch --allow-foreground --model Neon --prompt-file "E:\complex_prompt.txt" --context "E:\spec.md" --json

# 2) 随时查当前异步任务占用
node $script status --json

# 3) 继续监听直到完成并高保真读回（未指定 --out 且 >8000 字自动落盘；如遇到审批暂停，人工处理后也用此命令续监）
node $script watch --allow-foreground --task-id "<task_id>" --timeout 600 --json

# 4) 如需手动清理异常遗留的任务锁
node $script clear --task-id "<task_id>"
```

### 4. 纯只读读取当前对话最新回复
```powershell
node $script read --allow-foreground --json
# 绝不触碰剪贴板的纯 UIA 树直读：
node $script read --no-copy --json
```

## 退出码与安全红线

| 退出码 | 事件名 | 处理方式 |
| :---: | :--- | :--- |
| `0` | `DONE` / `DISPATCHED` / `CHECK_OK` / `READ_OK` | 成功 |
| `20` | `APPROVAL_NEEDED` | 检测到客户端审批/确认弹窗，**绝不自动点同意**，请用户本人核实处理后运行 `watch` 续监 |
| `124` | `TIMEOUT` | 等待超时；异步任务请继续 `watch`，切勿盲目重发 |
| `1` | `BUSY` / `ERROR` | 已有异步任务占用或执行报错，先运行 `status` / `check` 核查 |

- **敏感文件自动拦截**：`--context`、`--prompt-file`、`--attach` 均自动拒绝符号链接以及 `.env*`、`*.pem`、`*.key`、`id_rsa`、`credentials.json` 等敏感凭据文件。
- **PowerShell 5.1 传参最佳实践**：Windows PowerShell 5.1 向原生命令传递命令行参数时会剥离未转义的双引号并展开 `$变量`；凡是多行提示词、包含 Markdown 代码块/引号/`$` 符号的复杂任务，**一律使用 `--prompt-file <UTF-8 文件>` 或 `--prompt-file -`（stdin）**，避免命令行转义失真。
- **窗口遮挡与焦点说明**：即使 `Gemini.exe` 可见但未聚焦，Chromium 仍会拒绝 `navigator.clipboard.write`；因此在需要高保真复制或多行粘贴时建议始终带上 `--allow-foreground`，脚本会短暂显露聚焦完成操作并在 1 秒内自动把焦点还回原窗口（`watch` 期间遮挡态每 15 秒按需静默刷新一次）。

## v2.3.0 实测验收基线（2026-12-26）

- **v2.3.0 极限 7 步综合大阅兵（总耗时 6 分 46 秒，7/7 核心功能阶段全通过）**：
  - 双故障冷启动自愈：同时制造「残留解锁Carbon弹窗 + 隐藏至系统托盘（`hiddenWindowCount: 0`）」现场，`dispatch` 33.5s 内一键完成托盘自动唤起（`autoWakeOk: true`）→ 入口关闭升级弹窗（`autoHealUpsellOk: true`）→ 三附件（CSV/JSON/TXT）秒级就绪（`readyLogs: 3, timeoutLogs: 0`）→ 目录 2 文件打包与 `stdin` 派发；
  - 近 3 万字超长 `watch` 与多行 LF 剪贴板零污染：21 次心跳零早退，`copy_button_markdown` 完整读回 **29,305 字 / 345 行**（5 张大表 + 2×Mermaid + Python + YAML，命中全部三附件暗号与数据，无 UI 噪声），触发 `>8000` 字自动落盘，返回 `clipboardState: "restored"` 且多行 LF 剪贴板哨兵 `intact`；超长页 `check` 自动扩容读全 **1,055 节点**（`truncated: false`, `hasUpsellDialog: false`）；
  - 超长页续问、临时对话与双向模型切换：2.93 万字页内 `--chat current --mode keep` 精准读回第 2 条回复（2,128 字，`clipboardState: "restored"`, `clipIntact: true`）；`--chat temp --mode chat` 与 `Neon → Helium → Neon` 双向切模型均一次通过。
- **v2.3.0 新增自愈与还原专项验收（`allPassed: true`，30 秒）**：
  - 多行 LF 剪贴板还原：写入含 `\n` 的多行文本作为原始剪贴板，经 `read` / `ask` 后均返回 `clipboardRestored: true`, `clipboardState: "restored"`, `lfNormalizedIntact: true`；
  - 系统托盘隐藏自动唤起：关闭窗口藏入托盘（`hiddenWindowCountBeforeWake: 0`）后，`check --allow-foreground` 自动唤起 `Gemini.exe` 并返回 `CHECK_OK`（`version: "2.3.0"`, `model: "Neon"`）；
  - 入口级残留升级弹窗自愈：屏幕上残留「解锁Carbon」弹窗时，`check` 准确上报 `hasUpsellDialog: true`，随后 `ask --allow-foreground` 在入口自动点击「以后再说」自愈并成功完成任务。
- **全能力 6 阶段综合大考（总耗时 5 分 42 秒，6/6 核心功能阶段全通过）**：
  - 订阅升级弹窗自愈：故意请求 Pro 未解锁的 `--model Carbon`，精准识别「解锁Carbon」弹窗并自动点「以后再说」安全关闭（`caught=true, uiHealthy=true`），主界面零锁死；
  - 三附件连传 + 目录上下文 + `stdin` 管道：同时上传 `CSV` + `JSON` + `TXT` 三份附件均秒级就绪（`readyLogs: 3, timeoutLogs: 0`），目录 2 份上下文与三附件隐藏暗号/数据全部被正文准确引用；
  - 3 万字超长工程手册 `watch` 与扩容：`copy_button_markdown` 完整读回 **30,536 字 / 524 行**（5 张大表 + 2×Mermaid + Go/SQL/YAML 代码块），触发 `>8000` 字自动落盘，防串台机制在长耗时并发剪贴板变动下零串台；超长页 `check` 自动扩容读全 **1,463 节点**（`truncated: false`）；
  - 同页续问、临时对话与双向模型切换：3 万字超长页内 `--chat current --mode keep` 精准读回第 2 条回复（2,758 字）；`--chat temp --mode chat` 临时对话一次通过；`Neon → Helium → Neon` 真机双向自动切模型全部复核通过。
- **脏现场清场与并发防串台专项验收**：`/app` 空白页诱饵附件自动清场（`decoyAutoClearedByNewChat: true`, `noDecoyLeak: true`）、25,258 字毕业大考全 6 阶段剪贴板哨兵 `intact`，以及 `isClipboardMatchingUiaReply` 对外部短文本/无关长文本的精准拦截均 100% 通过。
