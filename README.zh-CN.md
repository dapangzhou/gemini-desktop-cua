# gemini-desktop-cua

<p align="center">
  <strong>在 Windows 10 / 11 上通过 <code>cua-driver</code> 稳定驱动官方 Gemini 桌面客户端（任务模式）——支持高保真原生 Markdown 读回、多附件上传、超长报告自动落盘与省额度质量门禁分流。</strong>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="./CHANGELOG.md">更新日志</a> ·
  <a href="https://github.com/dapangzhou/gemini-desktop-cua/releases">版本发布</a> ·
  <a href="./LICENSE">MIT 协议</a>
</p>

---

## 项目简介

`gemini-desktop-cua` 是一套面向 **Windows 10 / Windows 11** 的 **Antigravity 插件与多平台通用 Skill 组合包**。它直接驱动你本机已登录的官方 **Gemini 桌面客户端（`Gemini.exe`）**，**无需 `GEMINI_API_KEY`**，也不依赖 Win11 专属本地文件夹挂载，即可将其变成可控、可验证的深度任务执行引擎。

仓库包含两个互补技能及一条默认按需触发的条件规则：

| 组件 | 驱动引擎 | 适用场景 | 核心护栏与特性 |
| :--- | :--- | :--- | :--- |
| **`skills/gemini-desktop-cua`**（v2.3.0） | Node.js + `cua-driver` | 深度联网调研、2 万～3 万字超长报告、多文件 `--context` 与多附件 `--attach`、同步 `ask` / 异步 `dispatch+watch` | 托盘隐藏自动唤起、订阅升级弹窗自愈、UIA 超长页自动扩容（最高 12,000 节点）、剪贴板并发防串台、LF/CRLF 安全还原、敏感文件拦截 |
| **`skills/gemini-desktop-offload`** | PowerShell 5.1 + UIA | 将样板代码、批量数据清洗、独立脚本分流给桌面端 Gemini 以节省 Antigravity 额度 | 结构化 JSON 工单、写入白名单 / 只读路径保护、占位符拦截、本地零额度语法与单测门禁、最多 1 次同会话靶向自动返工 |
| **`rules/gemini-desktop-offload.md`** | 条件规则（`model_decision`） | 仅在用户明确提出“省额度 / 外包给桌面 Gemini”时按需触发分诊 | 平时零打扰；严禁自动同意任何客户端审批弹窗 |

---

## 核心架构

```mermaid
flowchart LR
    A["Coding Agent / CLI<br/>(Antigravity / Claude Code / Codex)"] --> B["gemini_cua.mjs v2.3.0<br/>(--prompt-file - / --context / --attach)"]
    B --> C["cua-driver<br/>(UIA 控件树 + 焦点管理 + 剪贴板)"]
    C --> D["Gemini.exe（任务模式）<br/>Neon / Helium / Carbon"]
    D --> E["高保真读回闭环<br/>滚底 → 焦点回车复制 →<br/>UIA 交叉防串台 → 核验还原剪贴板"]
    E --> F["结构化 JSON / 超长自动落盘（>8000 字）<br/>%LOCALAPPDATA%\\gemini-desktop-cua\\outputs\\"]
```

---

## 核心亮点（v2.3.0）

- **双通道上下文与多附件上传**：
  - `--context <文件|目录>` 自动递归打包文本/代码上下文，自动过滤符号链接、二进制文件、`node_modules`/`.git` 与 `.env*`、`*.pem`、`*.key`、`id_rsa`、`credentials.json` 等敏感凭据。
  - `--attach <文件>`（可重复）自动识别 Gemini 独立子进程弹出的 Win32「打开」对话框，跳过 `DropDown` 下拉箭头锁定确认按钮（`打开(O)`），采用原子剪贴板粘贴填路径，精准识别 `close <文件名>` 附件芯片并等待 `ProgressBar "正在加载附件"` 消失才放行发送，异常时自动点「取消」关闭弹窗绝不锁死主窗口。
- **多行提示词与 PowerShell 5.1 零坑传参**：
  - 支持 `--prompt-file <路径>` 以及 `--prompt-file -`（`stdin` 管道，自动剥离前导 UTF-8 BOM `\uFEFF`）。
  - 超过 300 字或含换行的提示词走原子剪贴板粘贴（`Ctrl+A → Ctrl+V`），结合输入框子 `Text` 节点与「发送」按钮交叉验证，彻底杜绝丢换行与误回车发送。
- **高保真原生 Markdown 读回与剪贴板防并发串台**：
  - 读回前自动短暂前置聚焦、滚到底部、通过 UIA 焦点 + `Return` 键触发最新「复制」按钮（彻底免疫底部输入栏浮层坐标遮挡），并以 200ms 间隔轮询异步剪贴板写入最长 2.6s。
  - **并发防串台（`isClipboardMatchingUiaReply`）**：拿剪贴板候选文本与 UIA 树直读正文做长度比例与 4 点特征片段交叉核验；即使你在长达数分钟的任务期间于其他窗口按了 `Ctrl+C`，也绝不会把无关文本误当成回答，且不覆盖你刚复制的新内容。
  - **安全还原（`restoreClipboardSafe`）**：最多 4 次退避重试 + LF/CRLF 归一化回读核验，并上报细粒度 `clipboardState` 字段。
- **全链路自愈机制**：
  - 窗口被点 `X` 隐藏进系统托盘时，`--allow-foreground` 自动单实例唤起 `Gemini.exe`。
  - 遇到未解锁模型的订阅升级弹窗（如 Pro 账号点击 `Carbon` 弹出「解锁Carbon」）时，自动点击「以后再说」优雅自愈（严格避开标题栏关闭键）。
  - 超长报告（2 万～3 万字）触发 `truncated=true` 时自动扩容重拉至最多 12,000 节点，底部按钮绝不截断。
  - `--chat new` 自动识别并逐个点掉 `/app` 空白首页上残留的旧附件芯片。
  - 未指定 `--out` 且回复超 8,000 字时自动落盘至 `%LOCALAPPDATA%\gemini-desktop-cua\outputs\<task_id>.md`。

---

## 环境依赖

1. **Windows 10 / Windows 11**，已安装并登录官方中文版 **Gemini 桌面客户端（`Gemini.exe`）**。
2. **Node.js 20+**（用于运行 `gemini_cua.mjs`）。
3. 已安装 **`cua-driver`**（位于 `%LOCALAPPDATA%\Programs\Cua\cua-driver\bin\cua-driver.exe` 或已加入 `PATH`）。

---

## 快速安装

```powershell
git clone https://github.com/dapangzhou/gemini-desktop-cua.git
cd gemini-desktop-cua

# 默认安装：将两个技能安装到 %USERPROFILE%\.gemini\config\skills\
# 并将按需触发规则安装到 %USERPROFILE%\.gemini\config\rules\gemini-desktop-offload.md
powershell.exe -NoProfile -File .\install.ps1

# 以 Antigravity Plugin 插件包形式安装：
powershell.exe -NoProfile -File .\install.ps1 -Mode plugin

# 仅安装两个技能到 Claude Code（%USERPROFILE%\.claude\skills\）：
powershell.exe -NoProfile -File .\install.ps1 -Mode claude

# 安装技能但不安装分流规则：
powershell.exe -NoProfile -File .\install.ps1 -SkipRule

# 一键干净卸载：
powershell.exe -NoProfile -File .\install.ps1 -Uninstall
```

---

## 常用命令速查（`gemini-desktop-cua`）

```powershell
$script = "$env:USERPROFILE\.gemini\config\skills\gemini-desktop-cua\scripts\gemini_cua.mjs"

# 1. 只读体检（带 --allow-foreground 可自动唤起隐藏在托盘的窗口并刷新遮挡态）
node $script check --allow-foreground --json

# 2. 同步执行深度任务（默认新开对话 + 任务模式 + 锁定 Neon + 600s 超时）
node $script ask --allow-foreground `
  --prompt "深度分析这份方案的架构瓶颈并给出可执行重构清单" `
  --context "E:\project\src" `
  --out "E:\project\gemini_review.md" --json

# 3. PowerShell 5.1 下通过 stdin 管道灌入多行/含引号/$变量的复杂提示词（务必设无 BOM UTF-8）
$OutputEncoding = [Text.UTF8Encoding]::new($false)
Get-Content "E:\prompt.txt" -Raw -Encoding UTF8 | node $script ask --allow-foreground --prompt-file - --json

# 4. 同时上传多个本地附件（CSV / PDF / TXT / 图片）
node $script ask --allow-foreground `
  --attach "E:\docs\report.pdf" `
  --attach "E:\docs\data.csv" `
  --prompt "交叉核对两份附件中的核心数据指标与风险点" --json

# 5. 异步派发与续监（适合 3~10 分钟超长调研任务）
node $script dispatch --allow-foreground --model Neon --prompt-file "E:\deep_prompt.txt" --json
node $script status --json
node $script watch --allow-foreground --task-id "<task_id>" --timeout 600 --json

# 6. 在当前超长任务对话内继续深入追问
node $script ask --chat current --mode keep --allow-foreground --prompt "把第 2 节浓缩成一张高管决策表" --json

# 7. 临时对话（不留历史）或纯 UIA 树直读（绝不触碰剪贴板）
node $script ask --chat temp --mode chat --allow-foreground --prompt "用三句话解释 HTTP/3" --json
node $script read --no-copy --json
```

---

## 退出码与安全红线

| 退出码 | 事件名 | 含义与处理方式 |
| :---: | :--- | :--- |
| `0` | `DONE` / `DISPATCHED` / `CHECK_OK` / `READ_OK` | 执行成功 |
| `20` | `APPROVAL_NEEDED` | 检测到客户端审批/确认弹窗，**绝不自动点同意**；请用户本人核实处理后用 `watch` 续监 |
| `124` | `TIMEOUT` | 等待超时；异步任务请用 `watch` 续监，切勿盲目重发 |
| `1` | `BUSY` / `ERROR` | 已有活跃任务锁或执行报错；先用 `status` / `check` 排查 |

---

## v2.3.0 实测验收基线

已在 Windows 11 + 官方中文版 Gemini 桌面客户端完成全链路压力验收：

- **7 步极限冷启动综合大阅兵（总耗时 6 分 46 秒，7/7 核心功能全通过）**：从「残留解锁Carbon弹窗 + 窗口隐藏进系统托盘（0 可见窗口）」双故障冷启动 → 33.5 秒自动唤起托盘窗口 + 自动关闭升级弹窗 + 三附件（CSV/JSON/TXT）秒级就绪 + 目录上下文与 `stdin` 派发 → `watch` 稳定读回 **29,305 字 / 345 行**原生 Markdown（5 张大表 + 2×Mermaid + Python/YAML 代码块）并自动落盘，多行 LF 剪贴板哨兵 `restored` 零污染 → 1,055 节点 `check` 自动扩容 → 超长页内 `--chat current` 续问（2,128 字）、`--chat temp` 临时对话与 `Neon ↔ Helium` 双向自动切模型全部通过。
- **专项防呆与盲测验收**：多行 LF 剪贴板归一化还原、托盘隐藏自动唤起、入口升级弹窗自愈、`/app` 空白页残留诱饵附件自动清场（`noDecoyLeak: true`）、双附件隐藏暗号 4/4 提取及并发剪贴板串台拦截均 100% 通过。

---

## 开源协议

[MIT License](./LICENSE) © 2026 [dapangzhou](https://github.com/dapangzhou)
