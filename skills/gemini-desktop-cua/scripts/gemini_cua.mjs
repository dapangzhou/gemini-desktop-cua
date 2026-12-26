#!/usr/bin/env node
/**
 * gemini-desktop-cua v2.3 驱动引擎（Windows 10 / 11 通用）
 *
 * 面向官方中文版桌面端 Gemini（默认：新开常规对话 + 任务模式 + 锁定 Neon 模型），
 * 全部窗口读取与操作均通过本机 cua-driver 执行：
 *   - 支持系统托盘隐藏窗口自动唤起（--allow-foreground）
 *   - 支持 Helium / Neon / Carbon 模型校验、自动切换及订阅升级弹窗自动关闭自愈
 *   - 支持多行/长提示词安全剪贴板原子粘贴与富文本子节点读回校验（防脏现场与误判）
 *   - 支持 --context 安全文本打包与 --attach 多附件上传（跨 PID 对话框 + 附件芯片与加载进度条精准就绪等待）
 *   - 支持同步长等待（ask，默认 600s + stderr 进度心跳）与异步调度（dispatch / watch / status / clear）
 *   - 支持超长对话 UIA 截断自动扩容（最高 12,000 节点）
 *   - 支持“滚底 + 焦点回车复制 + UIA 交叉核验防剪贴板并发串台 + LF/CRLF 归一化核验还原剪贴板”+ UIA 直读兜底
 *   - 支持 --out 显式落盘及超长回复（>8000 字）自动落盘防上下文溢出
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const APPROVAL_RE = /(允许一次|始终允许|仅允许一次|确认授权|Allow once|Always allow)/i;
const BLANK_PLACEHOLDERS = new Set([
  "",
  "问问 Gemini",
  "描述任务",
  "接着提问",
  "接下来做什么",
  "接下来做什么？",
  "Ask Gemini",
]);

const SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".turbo",
  "coverage",
]);

const SKIP_BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp",
  ".pdf", ".zip", ".gz", ".tar", ".7z", ".rar",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".pdb", ".obj",
  ".woff", ".woff2", ".ttf", ".eot", ".mp3", ".mp4", ".wav", ".avi",
  ".db", ".sqlite", ".sqlite3", ".lock",
]);

const SECRET_FILE_RE = /(^\.env($|\.)|^\.(npmrc|netrc|pypirc|htpasswd|git-credentials)$|\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx)$|^id_(rsa|ed25519|ecdsa|dsa)$|^credentials\.json$|.*(service[-_]?account|client[-_]?secret).*\.json$)/i;

const STATE_DIR = path.join(process.env.LOCALAPPDATA || process.env.TEMP || ".", "gemini-desktop-cua");
const STATE_FILE = path.join(STATE_DIR, "active_task.json");
const OUTPUTS_DIR = path.join(STATE_DIR, "outputs");
const AUTO_SAVE_THRESHOLD = 8000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function logHeartbeat(msg) {
  process.stderr.write(`[gemini-desktop-cua] ${msg}\n`);
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function findCuaDriverBin() {
  const localAppData = process.env.LOCALAPPDATA || "";
  const candidates = [
    process.env.CUA_DRIVER_PATH,
    path.join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe"),
    path.join(localAppData, "Programs", "trycua", "cua-driver-rs", "bin", "cua-driver.exe"),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  const whereRes = spawnSync("where.exe", ["cua-driver"], {
    encoding: "utf8",
    timeout: 4000,
    windowsHide: true,
  });
  if (whereRes.status === 0 && whereRes.stdout) {
    const first = whereRes.stdout.split(/\r?\n/)[0].trim();
    if (first && fs.existsSync(first)) return first;
  }
  throw new Error("未找到 cua-driver.exe，请先安装并启动 cua-driver。");
}

function runCua(bin, args, stdinObj = null, timeoutMs = 20000) {
  const input = stdinObj !== null ? JSON.stringify(stdinObj) : undefined;
  const res = spawnSync(bin, args, {
    input,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`执行 cua-driver 失败: ${res.error.message}`);
  }
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
  };
}

function callCuaTool(bin, toolName, payload = {}, timeoutMs = 20000) {
  const res = runCua(bin, ["call", toolName], payload, timeoutMs);
  let parsed = null;
  if (res.stdout) {
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      parsed = { rawText: res.stdout };
    }
  }
  if (!res.ok) {
    const detail = parsed?.message || parsed?.error || res.stderr || res.stdout || `exit ${res.status}`;
    const err = new Error(`cua-driver call ${toolName} 失败: ${detail}`);
    err.cuaResult = parsed;
    throw err;
  }
  return parsed;
}

function findGeminiExePath() {
  const localAppData = process.env.LOCALAPPDATA || "";
  const rootDir = path.join(localAppData, "Google", "Gemini");
  if (!fs.existsSync(rootDir)) return null;
  try {
    const appDirs = fs
      .readdirSync(rootDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^app-/i.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const dir of appDirs) {
      const exe = path.join(rootDir, dir, "Gemini.exe");
      if (fs.existsSync(exe)) return exe;
    }
    const directExe = path.join(rootDir, "Gemini.exe");
    if (fs.existsSync(directExe)) return directExe;
  } catch {}
  return null;
}

async function getGeminiWindow(bin, { autoWake = false } = {}) {
  const pickMainWindow = () => {
    const res = callCuaTool(bin, "list_windows", { app: "Gemini" }, 10000);
    const wins = Array.isArray(res?.windows) ? res.windows : [];
    if (wins.length === 0) return null;
    const mainCandidates = wins.filter((w) => !/^(打开|保存|另存为|Open|Save|Save As)$/i.test((w.title || "").trim()));
    const pool = mainCandidates.length > 0 ? mainCandidates : wins;
    const sorted = [...pool].sort((a, b) => {
      const isExactA = (a.title || "").trim() === "Gemini" ? 1 : 0;
      const isExactB = (b.title || "").trim() === "Gemini" ? 1 : 0;
      if (isExactA !== isExactB) return isExactB - isExactA;
      if (Boolean(a.minimized) !== Boolean(b.minimized)) return a.minimized ? 1 : -1;
      const areaA = (a.bounds?.width || 0) * (a.bounds?.height || 0);
      const areaB = (b.bounds?.width || 0) * (b.bounds?.height || 0);
      return areaB - areaA;
    });
    return sorted[0];
  };

  let found = pickMainWindow();
  if (!found && autoWake) {
    const exePath = findGeminiExePath();
    if (exePath) {
      logHeartbeat(`未检测到可见 Gemini 窗口（可能隐藏在系统托盘），正在自动唤起: ${path.basename(exePath)}`);
      try {
        const child = spawn(exePath, [], { detached: true, stdio: "ignore", windowsHide: false });
        child.unref();
      } catch {}
      for (let i = 0; i < 15; i++) {
        await sleep(400);
        found = pickMainWindow();
        if (found) break;
      }
    }
  }
  if (!found) {
    throw new Error("未检测到运行中的 Gemini 桌面端窗口，请先打开并登录中文版 Gemini 客户端（如隐藏在系统托盘可追加 --allow-foreground 自动唤起）。");
  }
  return found;
}

function restoreWindowByHwnd(bin, hwnd, session) {
  if (!hwnd || Number(hwnd) <= 0) return;
  try {
    const all = callCuaTool(bin, "list_windows", {}, 8000);
    const wins = Array.isArray(all?.windows) ? all.windows : [];
    const target = wins.find((w) => Number(w.window_id) === Number(hwnd));
    if (target?.pid) {
      callCuaTool(
        bin,
        "bring_to_front",
        { pid: Number(target.pid), window_id: Number(target.window_id), session },
        8000
      );
    }
  } catch {
    // 焦点恢复失败不影响主结果
  }
}

function bringGeminiToFront(bin, win, session) {
  const res = callCuaTool(
    bin,
    "bring_to_front",
    { pid: Number(win.pid), window_id: Number(win.window_id), session },
    8000
  );
  return res?.previous_fg_hwnd || null;
}

// ==================== 异步任务状态管理 ====================
function loadActiveTask() {
  if (!fs.existsSync(STATE_FILE)) return null;
  const raw = fs.readFileSync(STATE_FILE, "utf8").trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

function saveActiveTask(task) {
  ensureDir(STATE_DIR);
  const tmp = path.join(STATE_DIR, `active_task.${crypto.randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(task, null, 2), "utf8");
  fs.renameSync(tmp, STATE_FILE);
}

function clearActiveTask() {
  if (fs.existsSync(STATE_FILE)) {
    fs.unlinkSync(STATE_FILE);
  }
}

// ==================== 上下文打包（安全过滤） ====================
function isProbablyBinary(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function collectContextFiles(targets, maxBytes = 120_000) {
  const included = [];
  const skipped = [];
  let totalBytes = 0;

  function walk(absPath, rootLabel) {
    let stat;
    try {
      stat = fs.lstatSync(absPath);
    } catch (err) {
      skipped.push({ path: absPath, reason: err.message });
      return;
    }
    if (stat.isSymbolicLink()) {
      skipped.push({ path: absPath, reason: "symlink_skipped" });
      return;
    }
    const base = path.basename(absPath);
    if (stat.isDirectory()) {
      if (SKIP_DIRS.has(base)) {
        skipped.push({ path: absPath, reason: "skipped_dir" });
        return;
      }
      const entries = fs.readdirSync(absPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        walk(path.join(absPath, e.name), rootLabel);
      }
      return;
    }
    if (!stat.isFile()) return;
    if (SECRET_FILE_RE.test(base)) {
      skipped.push({ path: absPath, reason: "secret_file_excluded" });
      return;
    }
    const ext = path.extname(base).toLowerCase();
    if (SKIP_BINARY_EXTS.has(ext)) {
      skipped.push({ path: absPath, reason: "binary_extension" });
      return;
    }
    const buf = fs.readFileSync(absPath);
    if (isProbablyBinary(buf)) {
      skipped.push({ path: absPath, reason: "binary_content" });
      return;
    }
    if (totalBytes + buf.length > maxBytes) {
      skipped.push({ path: absPath, reason: "max_context_bytes_exceeded" });
      return;
    }
    totalBytes += buf.length;
    const rel = path.relative(path.dirname(rootLabel), absPath) || base;
    included.push({
      path: absPath,
      relativePath: rel.replace(/\\/g, "/"),
      bytes: buf.length,
      content: buf.toString("utf8"),
    });
  }

  for (const raw of targets) {
    if (!raw) continue;
    const resolved = path.resolve(raw);
    if (!fs.existsSync(resolved)) {
      throw new Error(`--context 路径不存在: ${raw}`);
    }
    walk(resolved, resolved);
  }
  return { included, skipped, totalBytes };
}

function buildFinalPrompt(basePrompt, contextPack) {
  if (!contextPack || contextPack.included.length === 0) return basePrompt;
  const sections = contextPack.included.map(
    (f) => `### File: ${f.relativePath}\n\`\`\`\n${f.content}\n\`\`\``
  );
  return `${basePrompt}\n\n---\n以下为附带的本地参考文件内容：\n\n${sections.join("\n\n")}`;
}

function validateAttachPaths(attachList) {
  const validated = [];
  for (const raw of attachList) {
    if (!raw) continue;
    const resolved = path.resolve(raw);
    if (!fs.existsSync(resolved)) {
      throw new Error(`--attach 附件不存在: ${raw}`);
    }
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`--attach 仅允许普通本地文件（拒绝符号链接或目录）: ${resolved}`);
    }
    if (SECRET_FILE_RE.test(path.basename(resolved))) {
      throw new Error(`安全拦截：拒绝上传疑似敏感凭据文件: ${resolved}`);
    }
    validated.push(resolved);
  }
  return validated;
}

// ==================== UIA 树解析与状态分析 ====================
function parseTreeMarkdown(treeMarkdown, snapshotId) {
  const lines = (treeMarkdown || "").split(/\r?\n/);
  const nodes = [];
  let i = 0;

  const logicalLines = [];
  for (const rawLine of lines) {
    if (/^\s*-\s+/.test(rawLine)) {
      logicalLines.push(rawLine);
    } else if (logicalLines.length > 0) {
      logicalLines[logicalLines.length - 1] += "\n" + rawLine;
    }
  }

  for (const line of logicalLines) {
    const m = line.match(/^(\s*)-\s+(?:\[(\d+)\]\s+)?([A-Za-z0-9_]+)(?:\s+"((?:[^"\\]|\\.)*)")?(?:\s+\[([\s\S]*)\])?\s*$/);
    if (!m) continue;
    const indent = m[1].length;
    const idx = m[2] !== undefined ? Number(m[2]) : null;
    const role = m[3];
    const name = m[4] !== undefined ? m[4].replace(/\\"/g, '"').replace(/\\\\/g, "\\") : "";
    const meta = m[5] || "";

    let value = null;
    const vm = meta.match(/value="([\s\S]*?)"(?:\s|$)/);
    if (vm) value = vm[1].replace(/\\"/g, '"');
    const selectedMatch = meta.match(/selected=(true|false)/);
    const selected = selectedMatch ? selectedMatch[1] === "true" : null;
    const actionsMatch = meta.match(/actions=\[([^\]]*)\]/);
    const actions = actionsMatch
      ? actionsMatch[1].split(",").map((s) => s.trim()).filter(Boolean)
      : [];

    nodes.push({
      order: i++,
      indent,
      idx,
      token: idx !== null && snapshotId ? `${snapshotId}:${idx}` : null,
      role,
      name,
      value,
      selected,
      actions,
      meta,
    });
  }
  return nodes;
}

function readWindowSnapshot(bin, win, session, { fullOutput = false, maxElements = 800 } = {}) {
  const fetchOnce = (limit) => {
    const payload = {
      pid: Number(win.pid),
      window_id: Number(win.window_id),
      session,
      include_screenshot: false,
      max_elements: limit,
    };
    if (fullOutput) payload.full_output = true;
    return callCuaTool(bin, "get_window_state", payload, 25000);
  };

  const initialLimit = fullOutput ? Math.max(3000, maxElements) : maxElements;
  let snap = fetchOnce(initialLimit);
  // 超长对话/报告页若触发 UIA 截断，按实际节点数自动扩容重拉一次，防止底部按钮（停止/复制/模式选择器）被裁掉
  if (snap.truncated) {
    const expandedLimit = Math.min(
      12000,
      Math.max(initialLimit * 2, Number(snap.total_element_count || 0) + 300, fullOutput ? 6000 : 3000)
    );
    if (expandedLimit > initialLimit) {
      snap = fetchOnce(expandedLimit);
    }
  }
  const nodes = parseTreeMarkdown(snap.tree_markdown || "", snap.snapshot_id);
  return { snap, nodes };
}

function collectEditorChildText(nodes, editNode, sendBtn, modeBtn) {
  const parts = [];
  if (editNode) {
    const startIdx = nodes.indexOf(editNode);
    if (startIdx !== -1) {
      for (let i = startIdx + 1; i < nodes.length; i++) {
        const n = nodes[i];
        if (n.indent <= editNode.indent) break;
        if (n.role === "Text") {
          const t = (n.name || n.value || "").trim();
          if (t && !BLANK_PLACEHOLDERS.has(t)) parts.push(t);
        }
      }
    }
  } else if (sendBtn || modeBtn) {
    // 多行长文本撑开富文本输入框后，Edit 节点可能被 UIA 省略，改从「将输入框展开至全屏模式」或「发送」前收集临近 Text
    const expandBtn = nodes.find((n) => n.role === "Button" && /将输入框展开至全屏模式|Expand input/i.test(n.name));
    const anchor = expandBtn || modeBtn || sendBtn;
    const anchorIdx = anchor ? nodes.indexOf(anchor) : -1;
    if (anchorIdx > 0) {
      for (let i = Math.max(0, anchorIdx - 60); i < anchorIdx; i++) {
        const n = nodes[i];
        if (n.role === "Text") {
          const t = (n.name || n.value || "").trim();
          if (t && !BLANK_PLACEHOLDERS.has(t) && !/^Gemini\b/.test(t)) parts.push(t);
        }
      }
    }
  }
  return parts.join("\n").trim();
}

function analyzeUi(snap, nodes) {
  const editNode =
    nodes.find((n) => n.role === "Edit" && /输入提示|Ask Gemini|Enter a prompt/i.test(n.name)) ||
    nodes.find((n) => n.role === "Edit") ||
    null;

  const modeBtn = nodes.find((n) => n.role === "Button" && /打开模式选择器/.test(n.name)) || null;
  let model = null;
  if (modeBtn) {
    const mm = modeBtn.name.match(/当前模式为[“"](.+?)[”"]/);
    if (mm) model = mm[1];
  }

  const plusBtn = nodes.find((n) => n.role === "Button" && n.name === "上传和工具") || null;
  const chatModeBtn = nodes.find((n) => n.role === "Button" && n.name === "对话") || null;
  const taskModeBtn = nodes.find((n) => n.role === "Button" && n.name === "任务") || null;
  const newChatBtn =
    nodes.find((n) => (n.role === "Hyperlink" || n.role === "Button") && n.name === "发起新对话") ||
    null;
  const tempChatBtn = nodes.find((n) => n.role === "Button" && n.name === "开启临时对话") || null;
  const sendBtn = nodes.find((n) => n.role === "Button" && (n.name === "发送" || n.name === "Send")) || null;
  const stopBtn =
    nodes.find((n) => n.role === "Button" && /^(停止回答|停止生成|Stop response|Stop generating)$/.test(n.name)) ||
    null;
  const scrollToBottomBtn =
    nodes.find((n) => n.role === "Button" && /^(滚动至底部|Scroll to bottom)$/i.test(n.name.trim())) || null;
  const approvalBtn = nodes.find((n) => n.role === "Button" && APPROVAL_RE.test(n.name)) || null;
  const copyReplyBtns = nodes.filter(
    (n) => n.role === "Button" && /^(复制|复制回答|Copy|Copy response)$/.test(n.name)
  );
  const removeAttachBtns = nodes.filter(
    (n) =>
      n.role === "Button" &&
      /^(移除|删除|close\s+|remove\s+)/i.test(n.name.trim()) &&
      n.name.trim() !== "移除附加的文件夹"
  );
  const uploadingAttachNode =
    nodes.find(
      (n) =>
        (n.role === "ProgressBar" && /加载附件|上传|loading|upload/i.test(n.name)) ||
        (n.role === "Text" && /^正在上传文件|^正在加载附件/i.test(n.name.trim()))
    ) || null;
  const upsellTitleNode =
    nodes.find(
      (n) => /model-upsell-sheet-title/i.test(n.meta) || (n.role === "Window" && /^解锁|^Unlock\b/i.test(n.name.trim()))
    ) || null;
  // 仅当明确存在订阅升级弹窗时才匹配取消按钮，严格避开标题栏「关闭」按钮
  const upsellDismissBtn = upsellTitleNode
    ? nodes.find(
        (n) => n.role === "Button" && /^(以后再说|暂不升级|Not now|Maybe later)$/i.test(n.name.trim()) && n.token
      ) || null
    : null;

  const editValueTrim = (editNode?.value ?? "").trim();
  const editorChildText = collectEditorChildText(nodes, editNode, sendBtn, modeBtn);
  const editorText = !BLANK_PLACEHOLDERS.has(editValueTrim) ? editValueTrim : editorChildText;
  const hasMeaningfulEditorText = Boolean(editorText) && !BLANK_PLACEHOLDERS.has(editorText);
  // Gemini 空输入框不显示「发送」按钮（仅显示「语音输入」），结合子节点文本彻底防多行草稿误判
  const isEditorBlank = !sendBtn && !hasMeaningfulEditorText;

  let currentMode = "unknown";
  if (taskModeBtn?.selected === true) currentMode = "task";
  else if (chatModeBtn?.selected === true) currentMode = "chat";

  return {
    snapshotId: snap.snapshot_id,
    degraded: Boolean(snap.degraded),
    degradedReason: snap.degraded_reason || null,
    totalElements: snap.total_element_count ?? nodes.length,
    truncated: Boolean(snap.truncated),
    model,
    currentMode,
    isEditorBlank,
    editValueTrim,
    editorText,
    hasStop: Boolean(stopBtn),
    hasSend: Boolean(sendBtn),
    hasApproval: Boolean(approvalBtn),
    approvalName: approvalBtn?.name || null,
    copyReplyCount: copyReplyBtns.length,
    attachmentCount: removeAttachBtns.length,
    hasUploadingAttachment: Boolean(uploadingAttachNode),
    hasUpsellDialog: Boolean(upsellTitleNode && upsellDismissBtn),
    upsellTitle: upsellTitleNode?.name || null,
    nodes: {
      editNode,
      modeBtn,
      plusBtn,
      chatModeBtn,
      taskModeBtn,
      newChatBtn,
      tempChatBtn,
      sendBtn,
      stopBtn,
      scrollToBottomBtn,
      copyReplyBtns,
      removeAttachBtns,
      upsellDismissBtn,
    },
  };
}

function joinInlineText(prev, next) {
  if (!prev) return next;
  if (!next) return prev;
  const needSpace = /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(next);
  return needSpace ? `${prev} ${next}` : `${prev}${next}`;
}

/**
 * UIA 树直读提取器（兜底及 --no-copy 模式使用）：
 * 锚定最后一个 Text "Gemini 说" 到操作按钮（重做/复制/显示更多选项）之间，
 * 跳过已有完整文本的 ListItem/Heading 子树防重复，并同行聚合段内加粗/链接文本。
 */
function extractLatestReplyFromNodes(nodes, promptText = "") {
  const editIdx = nodes.findIndex((n) => n.role === "Edit" && /输入提示|Ask Gemini|Enter a prompt/i.test(n.name));
  const upperBound = editIdx !== -1 ? editIdx : nodes.length;

  let lastGeminiSaidIdx = -1;
  for (let i = 0; i < upperBound; i++) {
    const n = nodes[i];
    if (n.role === "Text" && /^(Gemini 说|Gemini said)$/.test(n.name.trim())) {
      lastGeminiSaidIdx = i;
    }
  }

  let sliceStart = -1;
  if (lastGeminiSaidIdx !== -1) {
    sliceStart = lastGeminiSaidIdx + 1;
  } else {
    for (let i = 0; i < upperBound; i++) {
      const n = nodes[i];
      if (n.role === "Button" && /^(复制提示|修改|编辑提示|Copy prompt|Edit prompt)$/.test(n.name)) {
        sliceStart = i + 1;
      }
    }
  }
  if (sliceStart === -1 || sliceStart >= upperBound) return "";

  let sliceEnd = upperBound;
  for (let i = sliceStart; i < upperBound; i++) {
    const n = nodes[i];
    if (
      n.role === "Button" &&
      /^(重做|复制|复制回答|显示更多选项|答得好|答得不好|赞|赞一下|喜欢|踩|不喜欢|分享和导出|Redo|Copy|Copy response|Good response|Bad response)$/i.test(
        n.name.trim()
      )
    ) {
      sliceEnd = i;
      break;
    }
    if (n.role === "Group" && /id=user-query-content-/.test(n.meta)) {
      sliceEnd = i;
      break;
    }
  }

  const UI_NOISE = new Set([
    "Gemini 说",
    "Gemini said",
    "显示思路",
    "隐藏思路",
    "下一个任务交给我吧",
    "问问 Gemini",
    "描述任务",
    "接着提问",
    "复制代码",
    "临时对话",
    "与 Gemini 对话",
    "修改",
    "复制提示",
    "Gemini 是一款 AI 工具，其回答未必正确无误。",
    "Gemini 是一款 AI 工具，其回答未必正确无误，请注意核查。",
    "Gemini 可能会显示不准确的信息（包括有关人物的信息），因此请务必仔细核查其回答。",
  ]);

  const promptNorm = promptText.trim();
  const blocks = [];
  let currentParagraph = "";
  let skipUntilIndentLe = null;

  const flushParagraph = () => {
    const t = currentParagraph.trim();
    if (t && (blocks.length === 0 || blocks[blocks.length - 1] !== t)) {
      blocks.push(t);
    }
    currentParagraph = "";
  };

  for (let i = sliceStart; i < sliceEnd; i++) {
    const n = nodes[i];
    if (skipUntilIndentLe !== null) {
      if (n.indent > skipUntilIndentLe) continue;
      skipUntilIndentLe = null;
    }
    if (
      n.role === "Group" ||
      n.role === "Custom" ||
      n.role === "List" ||
      n.role === "Table" ||
      n.role === "TableRow" ||
      n.role === "Row" ||
      n.role === "Separator"
    ) {
      flushParagraph();
      continue;
    }
    if (n.role === "ListItem" || n.role === "Heading") {
      flushParagraph();
      const ownText = (n.name || n.value || "").trim();
      if (ownText && !UI_NOISE.has(ownText) && !/^显示思路|^隐藏思路/.test(ownText)) {
        const formatted = n.role === "ListItem" ? `- ${ownText}` : `\n## ${ownText}`;
        if (blocks.length === 0 || blocks[blocks.length - 1] !== formatted) blocks.push(formatted);
        skipUntilIndentLe = n.indent;
      }
      continue;
    }
    if (n.role === "Code") {
      flushParagraph();
      const codeText = (n.name || n.value || "").trim();
      if (codeText && !UI_NOISE.has(codeText)) {
        if (blocks.length === 0 || blocks[blocks.length - 1] !== codeText) blocks.push(codeText);
        skipUntilIndentLe = n.indent;
      }
      continue;
    }
    if (n.role === "DataItem" || n.role === "HeaderItem") {
      const cellText = (n.name || n.value || "").trim();
      if (cellText && !UI_NOISE.has(cellText)) {
        currentParagraph = currentParagraph ? `${currentParagraph} | ${cellText}` : cellText;
        skipUntilIndentLe = n.indent;
      }
      continue;
    }
    if (n.role === "Text" || n.role === "Hyperlink") {
      const text = (n.name || "").trim();
      if (!text || UI_NOISE.has(text)) continue;
      if (/^Google 账号/.test(text) || /^显示思路|^隐藏思路/.test(text)) continue;
      if (promptNorm && (text === promptNorm || text === `你说 ${promptNorm}`)) continue;
      currentParagraph = joinInlineText(currentParagraph, text);
      if (n.role === "Hyperlink") skipUntilIndentLe = n.indent;
    }
  }
  flushParagraph();

  const deduped = [];
  for (const b of blocks) {
    if (deduped.length > 0 && deduped[deduped.length - 1] === b) continue;
    deduped.push(b);
  }
  return deduped.join("\n").trim();
}

// ==================== 交互原语（全部通过 cua-driver） ====================
function clickToken(bin, win, session, token, allowForeground = false) {
  const payload = {
    pid: Number(win.pid),
    window_id: Number(win.window_id),
    session,
    element_token: token,
    delivery_mode: "background",
  };
  try {
    return callCuaTool(bin, "click", payload, 15000);
  } catch (err) {
    if (allowForeground && /(background_unavailable|background_occluded)/i.test(err.message)) {
      return callCuaTool(bin, "click", { ...payload, delivery_mode: "foreground" }, 15000);
    }
    throw err;
  }
}

async function restoreClipboardSafe(bin, session, originalText, maxAttempts = 4) {
  const normExpected = (originalText ?? "").replace(/\r\n/g, "\n");
  const delays = [120, 180, 260, 360];
  for (let i = 0; i < maxAttempts; i++) {
    await sleep(delays[i] ?? 250);
    try {
      callCuaTool(bin, "clipboard_write", { text: originalText, session }, 8000);
      await sleep(100);
      const verify = callCuaTool(bin, "clipboard_read", { include_text: true, session }, 8000);
      if (typeof verify?.text === "string" && verify.text.replace(/\r\n/g, "\n") === normExpected) {
        return true;
      }
    } catch {
      // 剪贴板句柄被 Chromium 短暂占用，退避重试
    }
  }
  return false;
}

async function pasteTextIntoEditor(bin, win, session, token, text) {
  let hadOriginalText = false;
  let originalText = "";
  try {
    const beforeClip = callCuaTool(bin, "clipboard_read", { include_text: true, session }, 8000);
    if (typeof beforeClip?.text === "string") {
      hadOriginalText = true;
      originalText = beforeClip.text;
    }
  } catch {
    // 原剪贴板为空或非文本时跳过还原
  }

  try {
    callCuaTool(bin, "clipboard_write", { text, session }, 8000);
    callCuaTool(
      bin,
      "click",
      {
        pid: Number(win.pid),
        window_id: Number(win.window_id),
        session,
        element_token: token,
        delivery_mode: "foreground",
      },
      15000
    );
    await sleep(180);
    // 先全选清空残余再一次性粘贴，完整保留换行与 Markdown 语法且避免 \n 误触发送
    callCuaTool(
      bin,
      "press_key",
      {
        pid: Number(win.pid),
        window_id: Number(win.window_id),
        session,
        key: "a",
        modifiers: ["ctrl"],
        delivery_mode: "foreground",
      },
      10000
    );
    await sleep(80);
    callCuaTool(
      bin,
      "press_key",
      {
        pid: Number(win.pid),
        window_id: Number(win.window_id),
        session,
        key: "v",
        modifiers: ["ctrl"],
        delivery_mode: "foreground",
      },
      10000
    );
    await sleep(300);
    return { method: "clipboard_paste_foreground" };
  } finally {
    if (hadOriginalText) {
      await restoreClipboardSafe(bin, session, originalText);
    }
  }
}

async function setEditorText(bin, win, session, token, text, allowForeground = false) {
  const isMultilineOrLong = /[\r\n]/.test(text) || text.length > 300;
  // 多行或超长提示词在允许前台时直接走剪贴板原子粘贴，避免 Chromium 富文本输入框 set_value 丢行/错位
  if (isMultilineOrLong && allowForeground) {
    try {
      return await pasteTextIntoEditor(bin, win, session, token, text);
    } catch {
      // 回退到 set_value
    }
  }

  try {
    return {
      method: "set_value",
      res: callCuaTool(
        bin,
        "set_value",
        {
          pid: Number(win.pid),
          window_id: Number(win.window_id),
          session,
          element_token: token,
          value: text,
          delivery_mode: "background",
        },
        15000
      ),
    };
  } catch (err) {
    if (!allowForeground) throw err;
  }

  try {
    return {
      method: "set_value_foreground",
      res: callCuaTool(
        bin,
        "set_value",
        {
          pid: Number(win.pid),
          window_id: Number(win.window_id),
          session,
          element_token: token,
          value: text,
          delivery_mode: "foreground",
        },
        15000
      ),
    };
  } catch {
    return {
      method: "type_text_foreground",
      res: callCuaTool(
        bin,
        "type_text",
        {
          pid: Number(win.pid),
          window_id: Number(win.window_id),
          session,
          element_token: token,
          text,
          delivery_mode: "foreground",
        },
        15000
      ),
    };
  }
}

function isPromptVerifiedInUi(ui, snap, expectedPrompt) {
  const expectLines = expectedPrompt
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length >= 2);
  const firstLine = expectLines[0] || expectedPrompt.trim();
  const probe = firstLine.slice(0, 24);
  const tailLine = expectLines[expectLines.length - 1] || firstLine;
  const tailProbe = tailLine.slice(0, 20);

  const editorNorm = (ui.editorText || ui.editValueTrim || "").replace(/\r\n/g, "\n").trim();
  if (editorNorm && probe && editorNorm.includes(probe)) {
    return true;
  }
  // 多行长文本在 Chromium UIA 中可能仅展开为子 Text 节点并点亮「发送」按钮
  if (ui.hasSend) {
    const tree = snap?.tree_markdown || "";
    if (!probe || tree.includes(probe) || (tailProbe && tree.includes(tailProbe))) {
      return true;
    }
  }
  return false;
}

function modelMatches(actual, expected) {
  if (!expected || expected === "*") return true;
  if (!actual) return false;
  const a = actual.trim().toLowerCase();
  const e = expected.trim().toLowerCase();
  return a === e || a.includes(e);
}

/**
 * 校验并按需通过模式选择器自动切换模型（Helium / Neon / Carbon）。
 */
async function ensureModelSelected(bin, win, session, targetModel, allowForeground) {
  if (!targetModel || targetModel === "*") {
    return readWindowSnapshot(bin, win, session, { maxElements: 1000 });
  }
  let { snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 1000 });
  let ui = analyzeUi(snap, nodes);
  if (modelMatches(ui.model, targetModel)) {
    return { snap, nodes };
  }
  if (!ui.nodes.modeBtn?.token) {
    throw new Error(`未找到模式选择器按钮，无法切换到模型「${targetModel}」（当前模型：${ui.model || "未知"}）。`);
  }

  logHeartbeat(`当前模型为「${ui.model || "未知"}」，正在自动切换至「${targetModel}」...`);
  clickToken(bin, win, session, ui.nodes.modeBtn.token, allowForeground);
  await sleep(600);

  ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 1000 }));
  const radioRe = new RegExp(targetModel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  const candidates = nodes.filter(
    (n) => (n.role === "RadioButton" || n.role === "MenuItem") && radioRe.test(n.name) && n.token
  );

  if (candidates.length === 0) {
    // 关闭下拉框
    try {
      callCuaTool(bin, "press_key", {
        pid: Number(win.pid),
        window_id: Number(win.window_id),
        session,
        key: "escape",
        delivery_mode: allowForeground ? "foreground" : "background",
      }, 5000);
    } catch {}
    throw new Error(`模式选择器中未找到匹配「${targetModel}」的模型选项（可选通常为 Helium / Neon / Carbon）。`);
  }

  clickToken(bin, win, session, candidates[0].token, allowForeground);
  await sleep(750);

  ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 800 }));
  // 检测是否触发了订阅升级拦截弹窗（如 Pro 账号点击 Carbon 弹出「解锁Carbon」）
  const upsellTitleNode = nodes.find(
    (n) => /model-upsell-sheet-title/i.test(n.meta) || (n.role === "Window" && /^解锁|^Unlock\b/i.test(n.name.trim()))
  );
  const dismissUpsellBtn = nodes.find(
    (n) => n.role === "Button" && /^(以后再说|暂不升级|Not now|Maybe later)$/i.test(n.name.trim()) && n.token
  );
  if (upsellTitleNode && dismissUpsellBtn) {
    const upsellLabel = upsellTitleNode.name || `解锁${targetModel}`;
    try {
      clickToken(bin, win, session, dismissUpsellBtn.token, allowForeground);
      await sleep(500);
    } catch {}
    throw new Error(
      `当前账号订阅未解锁模型「${targetModel}」（检测到「${upsellLabel}」升级弹窗，已自动点击「${dismissUpsellBtn.name}」关闭，主界面未受影响），请改用当前账号可用模型（如 Neon / Helium）。`
    );
  }

  ui = analyzeUi(snap, nodes);
  if (!modelMatches(ui.model, targetModel)) {
    throw new Error(`自动切换模型后校验失败：期望「${targetModel}」，实际仍为「${ui.model}」。`);
  }
  logHeartbeat(`模型已成功切换为「${ui.model}」`);
  return { snap, nodes };
}

/**
 * 通过「+ 上传和工具 → 上传文件」上传本地附件（需配合系统打开文件对话框）。
 */
async function attachLocalFiles(bin, win, session, attachPaths, allowForeground) {
  if (!attachPaths || attachPaths.length === 0) return;

  for (const filePath of attachPaths) {
    let { snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 500 });
    let ui = analyzeUi(snap, nodes);
    const beforeCount = ui.attachmentCount;

    if (!ui.nodes.plusBtn?.token) {
      throw new Error("未找到「上传和工具」(+) 按钮，无法上传附件。");
    }
    logHeartbeat(`正在上传附件: ${path.basename(filePath)}`);
    clickToken(bin, win, session, ui.nodes.plusBtn.token, allowForeground);
    await sleep(600);

    ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 600 }));
    const uploadItem = nodes.find(
      (n) => n.role === "MenuItem" && /上传文件|Upload file/i.test(n.name) && n.token
    );
    if (!uploadItem) {
      throw new Error("展开「上传和工具」后未找到「上传文件」菜单项。");
    }
    clickToken(bin, win, session, uploadItem.token, allowForeground);

    // 等待系统「打开」文件选择对话框出现（可能归属 Gemini 独立子进程 PID，因此不限定主窗口 pid）
    let dialogWin = null;
    let fileEditToken = null;
    let openBtnToken = null;
    let dialogSnapWin = win;

    for (let attempt = 0; attempt < 20; attempt++) {
      await sleep(300);
      const appWinsRes = callCuaTool(bin, "list_windows", { app: "Gemini" }, 8000);
      let candidateWins = Array.isArray(appWinsRes?.windows) ? appWinsRes.windows : [];
      dialogWin = candidateWins.find(
        (w) => Number(w.window_id) !== Number(win.window_id) && /^(打开|Open)$/i.test((w.title || "").trim())
      );
      if (!dialogWin) {
        const allWinsRes = callCuaTool(bin, "list_windows", {}, 8000);
        const allWins = Array.isArray(allWinsRes?.windows) ? allWinsRes.windows : [];
        dialogWin = allWins.find(
          (w) => Number(w.window_id) !== Number(win.window_id) && /^(打开|Open)$/i.test((w.title || "").trim())
        );
      }
      if (!dialogWin) continue;
      dialogSnapWin = dialogWin;
      // 等待系统文件对话框目录列表稳定，避免刚弹出瞬间触发 desktop changed
      await sleep(350);
      const dState = readWindowSnapshot(bin, dialogSnapWin, session, { maxElements: 400 });
      const editCtrl = dState.nodes.find(
        (n) => n.role === "Edit" && /(文件名|File name)/i.test(n.name) && n.token
      );
      // 必须排除 ComboBox 的 DropDown 下拉箭头（id=DropDown），优先匹配真正提交按钮（id=1 或 打开(O)）
      const openBtn =
        dState.nodes.find(
          (n) =>
            n.role === "Button" &&
            n.token &&
            !/id=DropDown\b/i.test(n.meta) &&
            (/\bid=1\b/.test(n.meta) || /^(打开\(O\)|Open)$/i.test(n.name.trim()))
        ) ||
        dState.nodes.find(
          (n) =>
            n.role === "Button" &&
            n.token &&
            !/id=DropDown\b/i.test(n.meta) &&
            /^(打开|打开\(O\)|Open)$/i.test(n.name.trim())
        );
      if (editCtrl && openBtn) {
        fileEditToken = editCtrl.token;
        openBtnToken = openBtn.token;
        break;
      }
    }

    const closeDialogBestEffort = (dlgWin) => {
      if (!dlgWin) return;
      try {
        const ds = readWindowSnapshot(bin, dlgWin, session, { maxElements: 400 });
        const cancelBtn = ds.nodes.find((n) => n.role === "Button" && /^(取消|Cancel)$/i.test(n.name.trim()) && n.token);
        if (cancelBtn) {
          callCuaTool(
            bin,
            "click",
            {
              pid: Number(dlgWin.pid),
              window_id: Number(dlgWin.window_id),
              session,
              element_token: cancelBtn.token,
              delivery_mode: "background",
            },
            8000
          );
          return;
        }
      } catch {}
      try {
        callCuaTool(
          bin,
          "press_key",
          {
            pid: Number(dlgWin.pid),
            window_id: Number(dlgWin.window_id),
            session,
            key: "escape",
            delivery_mode: "foreground",
          },
          5000
        );
      } catch {}
    };

    if (!fileEditToken || !openBtnToken) {
      closeDialogBestEffort(dialogWin);
      throw new Error("未检测到系统「打开」文件对话框或缺少文件名输入框，无法完成附件上传。");
    }

    try {
      // Win32「打开」对话框的 ComboBox FileName Edit 对 set_value 会报 option_not_found，
      // 直接刷新 token 后走原子剪贴板粘贴（完整保留中文/空格/长路径且自动还原原剪贴板）
      const dFresh = readWindowSnapshot(bin, dialogSnapWin, session, { maxElements: 400 });
      const freshEdit = dFresh.nodes.find((n) => n.role === "Edit" && /(文件名|File name)/i.test(n.name) && n.token);
      const freshOpen =
        dFresh.nodes.find(
          (n) =>
            n.role === "Button" &&
            n.token &&
            !/id=DropDown\b/i.test(n.meta) &&
            (/\bid=1\b/.test(n.meta) || /^(打开\(O\)|Open)$/i.test(n.name.trim()))
        ) || null;
      if (freshEdit?.token) fileEditToken = freshEdit.token;
      if (freshOpen?.token) openBtnToken = freshOpen.token;
      await pasteTextIntoEditor(bin, dialogSnapWin, session, fileEditToken, filePath);
      await sleep(250);
      // Win32 标准文件对话框确认按钮优先走 background UIA Invoke；
      // 若走 foreground 时对话框立刻关闭把焦点还给主窗口 PID，cua-driver 可能报 foreground_unavailable，属正常关闭
      try {
        clickToken(bin, dialogSnapWin, session, openBtnToken, true);
      } catch (clickErr) {
        if (!/foreground_unavailable/i.test(clickErr.message)) {
          throw clickErr;
        }
      }
    } catch (err) {
      closeDialogBestEffort(dialogSnapWin);
      throw err;
    }

    // 等待文件成功挂载并完成加载（芯片数增加或出现文件名芯片，且「正在加载附件」进度条消失）
    const baseStem = path.basename(filePath, path.extname(filePath)).toLowerCase();
    let chipSeen = false;
    let attachedReady = false;
    for (let wIdx = 0; wIdx < 40; wIdx++) {
      await sleep(400);
      ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 800 }));
      ui = analyzeUi(snap, nodes);
      const hasNamedChip = nodes.some(
        (n) => n.role === "Button" && n.name.toLowerCase().includes(baseStem)
      );
      if (ui.attachmentCount > beforeCount || hasNamedChip) {
        chipSeen = true;
        if (!ui.hasUploadingAttachment) {
          attachedReady = true;
          logHeartbeat(`附件就绪: ${path.basename(filePath)} (共 ${Math.max(ui.attachmentCount, beforeCount + 1)} 个)`);
          break;
        }
      }
    }
    if (!attachedReady) {
      logHeartbeat(
        chipSeen
          ? `提示：附件 ${path.basename(filePath)} 已挂载但仍在加载，继续校验后续发送。`
          : `提示：附件 ${path.basename(filePath)} 已提交到对话框，继续校验后续发送。`
      );
    }
  }
}

function normalizeForMatch(text) {
  return (text || "")
    .replace(/[`*_#>\-|~[\]()]/g, " ")
    .replace(/\s+/g, "")
    .toLowerCase();
}

/**
 * 防止剪贴板并发串台（例如长任务读回瞬间用户在其他窗口按了 Ctrl+C）：
 * 拿剪贴板候选文本与 UIA 树直读正文做长度比例 + 多点特征子串交叉核验。
 */
function isClipboardMatchingUiaReply(candidate, uiaReply) {
  const cand = (candidate || "").trim();
  if (!cand) return false;
  const uia = (uiaReply || "").trim();
  if (uia.length < 30) return true;

  // 若 UIA 树明显是长回复（>=200 字），而剪贴板文本极短（<25% 且 <120 字），大概率是外部并发复制的无关文本
  if (uia.length >= 200 && cand.length < Math.min(120, Math.floor(uia.length * 0.25))) {
    return false;
  }

  const candNorm = normalizeForMatch(cand);
  const uiaNorm = normalizeForMatch(uia);
  if (uiaNorm.length < 20) return true;

  // 从 UIA 正文头、1/3、2/3、尾采样 10~14 字符探针，至少命中 1 处即确认为同一条回复
  const probeLen = Math.min(12, Math.max(6, Math.floor(uiaNorm.length / 4)));
  const positions = [
    0,
    Math.floor(uiaNorm.length * 0.33),
    Math.floor(uiaNorm.length * 0.66),
    Math.max(0, uiaNorm.length - probeLen),
  ];
  for (const pos of positions) {
    const probe = uiaNorm.slice(pos, pos + probeLen);
    if (probe.length >= 6 && candNorm.includes(probe)) {
      return true;
    }
  }
  return false;
}

async function pollClipboardUntilChanged(
  bin,
  session,
  sentinel,
  maxWaitMs = 2600,
  intervalMs = 200,
  { validator = null, onForeignClip = null } = {}
) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    try {
      const clipRes = callCuaTool(bin, "clipboard_read", { include_text: true, session }, 8000);
      const txt = typeof clipRes?.text === "string" ? clipRes.text.trim() : "";
      if (txt && txt !== sentinel) {
        if (!validator || validator(txt)) {
          return txt;
        }
        // 检测到用户/外部工具并发写入无关剪贴板内容：记住它以便还原时保留用户最新剪贴板，然后继续等待真正复制结果
        if (onForeignClip) onForeignClip(clipRes.text);
      }
    } catch {
      // 偶发剪贴板锁争用，下一轮重试
    }
  }
  return "";
}

/**
 * 读回最新完整回复：
 * 默认优先“备份剪贴板 -> 滚到底部 -> 通过焦点键盘回车（防底部输入栏坐标遮挡）或点击「复制」
 * -> 轮询等待异步剪贴板写入完成（最长 2.6s）-> 立即还原原剪贴板”；
 * 若 --no-copy 或复制失败，自动降级为 UIA 树直读提取器。
 */
async function readLatestReplyHighFidelity(bin, win, session, nodes, ui, promptText, { useCopy = true, allowForeground = false } = {}) {
  let workNodes = nodes;
  let workUi = ui;

  if (useCopy && workUi.nodes.copyReplyBtns.length > 0) {
    let hadOriginalText = false;
    let originalText = "";
    try {
      const beforeClip = callCuaTool(bin, "clipboard_read", { include_text: true, session }, 8000);
      if (typeof beforeClip?.text === "string") {
        hadOriginalText = true;
        originalText = beforeClip.text;
      }
    } catch {
      // 无法读取原剪贴板（例如原剪贴板是图片或空），跳过文本还原
    }

    const sentinel = `__GEMINI_CUA_SENTINEL_${crypto.randomBytes(6).toString("hex")}__`;
    let copied = "";
    try {
      // 若页面存在「滚动至底部」按钮，先滚到底部并刷新 snapshot，确保底部「复制」按钮可见且 token 新鲜
      if (workUi.nodes.scrollToBottomBtn?.token) {
        try {
          clickToken(bin, win, session, workUi.nodes.scrollToBottomBtn.token, allowForeground);
          await sleep(450);
          const refreshed = readWindowSnapshot(bin, win, session, { fullOutput: true });
          workNodes = refreshed.nodes;
          workUi = analyzeUi(refreshed.snap, refreshed.nodes);
        } catch {}
      }

      // 预先提取 UIA 树正文用于与剪贴板内容做防串台交叉核验（防长任务读回瞬间用户并发 Ctrl+C 混入无关文本）
      const uiaAnchorReply = extractLatestReplyFromNodes(workNodes, promptText);
      const pollOpts = {
        validator: (txt) => isClipboardMatchingUiaReply(txt, uiaAnchorReply),
        onForeignClip: (foreignRaw) => {
          hadOriginalText = true;
          originalText = foreignRaw;
        },
      };

      const lastCopyBtn = workUi.nodes.copyReplyBtns[workUi.nodes.copyReplyBtns.length - 1];
      if (lastCopyBtn?.token) {
        callCuaTool(bin, "clipboard_write", { text: sentinel, session }, 8000);

        // 策略 1（优先，窗口已前置时最稳）：UIA 聚焦按钮 + Return 触发，彻底免疫底部输入栏坐标遮挡
        if (allowForeground) {
          try {
            callCuaTool(
              bin,
              "press_key",
              {
                pid: Number(win.pid),
                window_id: Number(win.window_id),
                session,
                element_token: lastCopyBtn.token,
                key: "return",
                delivery_mode: "foreground",
              },
              15000
            );
            copied = await pollClipboardUntilChanged(bin, session, sentinel, 2600, 200, pollOpts);
          } catch {}
        }

        // 策略 2：后台点击（纯后台模式或策略 1 未命中时）
        if (!copied) {
          try {
            const freshBg = readWindowSnapshot(bin, win, session, { fullOutput: true });
            workNodes = freshBg.nodes;
            workUi = analyzeUi(freshBg.snap, freshBg.nodes);
            const bgCopyBtn = workUi.nodes.copyReplyBtns[workUi.nodes.copyReplyBtns.length - 1];
            if (bgCopyBtn?.token) {
              callCuaTool(bin, "clipboard_write", { text: sentinel, session }, 8000);
              callCuaTool(
                bin,
                "click",
                {
                  pid: Number(win.pid),
                  window_id: Number(win.window_id),
                  session,
                  element_token: bgCopyBtn.token,
                  delivery_mode: "background",
                },
                15000
              );
              copied = await pollClipboardUntilChanged(bin, session, sentinel, 1800, 200, pollOpts);
            }
          } catch {}
        }

        // 策略 3：前台向下滚页 + 前台点击兜底
        if (!copied && allowForeground) {
          try {
            callCuaTool(
              bin,
              "scroll",
              {
                pid: Number(win.pid),
                window_id: Number(win.window_id),
                session,
                direction: "down",
                by: "page",
                amount: 10,
                delivery_mode: "foreground",
              },
              10000
            );
            await sleep(350);
          } catch {}
          const fresh = readWindowSnapshot(bin, win, session, { fullOutput: true });
          workNodes = fresh.nodes;
          workUi = analyzeUi(fresh.snap, fresh.nodes);
          const freshCopyBtn = workUi.nodes.copyReplyBtns[workUi.nodes.copyReplyBtns.length - 1];
          if (freshCopyBtn?.token) {
            callCuaTool(bin, "clipboard_write", { text: sentinel, session }, 8000);
            callCuaTool(
              bin,
              "click",
              {
                pid: Number(win.pid),
                window_id: Number(win.window_id),
                session,
                element_token: freshCopyBtn.token,
                delivery_mode: "foreground",
              },
              15000
            );
            copied = await pollClipboardUntilChanged(bin, session, sentinel, 2600, 200, pollOpts);
          }
        }

        if (copied) {
          let restored = false;
          let clipboardState = "no_text_to_restore";
          if (hadOriginalText) {
            restored = await restoreClipboardSafe(bin, session, originalText);
            clipboardState = restored ? "restored" : "restore_failed";
            hadOriginalText = false;
          }
          return {
            reply: copied,
            readMethod: "copy_button_markdown",
            clipboardRestored: restored,
            clipboardState,
          };
        }
      }
    } catch (err) {
      logHeartbeat(`复制按钮保真读取失败，自动降级到 UIA 直读: ${err.message}`);
    } finally {
      if (!copied) {
        // 避免极慢的异步剪贴板写入在刚还原后反向覆盖原剪贴板
        await sleep(350);
      }
      if (hadOriginalText) {
        await restoreClipboardSafe(bin, session, originalText);
      }
    }
  }

  const uiaReply = extractLatestReplyFromNodes(workNodes, promptText);
  return {
    reply: uiaReply,
    readMethod: "uia_tree",
    clipboardRestored: false,
    clipboardState: useCopy ? "fallback_uia_tree" : "skipped_no_copy",
  };
}

function finalizeDelivery(resultObj, opts, taskId) {
  const replyText = resultObj.reply || "";
  let savedPath = null;

  if (opts.outFile) {
    savedPath = path.resolve(opts.outFile);
    ensureDir(path.dirname(savedPath));
    fs.writeFileSync(savedPath, replyText, "utf8");
    resultObj.output_file = savedPath;
  } else if (replyText.length > AUTO_SAVE_THRESHOLD) {
    ensureDir(OUTPUTS_DIR);
    savedPath = path.join(OUTPUTS_DIR, `${taskId || "reply-" + Date.now()}.md`);
    fs.writeFileSync(savedPath, replyText, "utf8");
    resultObj.output_file = savedPath;
    resultObj.reply_truncated = true;
    resultObj.reply_total_chars = replyText.length;
    resultObj.reply =
      replyText.slice(0, 2000) +
      `\n\n...[完整内容共 ${replyText.length} 字符，已自动保存至 ${savedPath}]`;
  }

  return resultObj;
}

// ==================== 轮询等待闭环（ask / watch 共享） ====================
async function watchUntilComplete(bin, win, session, taskMeta, opts, stateHolder) {
  const deadline = Date.now() + Math.max(15, opts.timeoutSec) * 1000;
  const startTs = taskMeta.startedAtMs || Date.now();
  let sawGenerating = Boolean(taskMeta.sawGenerating);
  let lastReply = "";
  let stableTicks = 0;
  let pollCount = 0;
  let lastHeartbeatTs = Date.now();

  while (Date.now() < deadline) {
    await sleep(1500);
    pollCount++;
    let { snap, nodes } = readWindowSnapshot(bin, win, session, { fullOutput: true });
    let ui = analyzeUi(snap, nodes);

    // 窗口被遮挡导致 UIA 可能停滞时，每 10 轮（约 15s）极短暂刷新一次并立即还回焦点
    if (ui.degraded && opts.allowForeground && pollCount % 10 === 0) {
      const probeReply = extractLatestReplyFromNodes(nodes, taskMeta.promptText || "");
      if (!probeReply || probeReply === taskMeta.beforeReplySnapshot || ui.hasStop) {
        stateHolder.savedPrevHwnd = bringGeminiToFront(bin, win, session);
        await sleep(300);
        ({ snap, nodes } = readWindowSnapshot(bin, win, session, { fullOutput: true }));
        ui = analyzeUi(snap, nodes);
        restoreWindowByHwnd(bin, stateHolder.savedPrevHwnd, session);
        stateHolder.savedPrevHwnd = null;
      }
    }

    if (ui.hasApproval) {
      if (taskMeta.persistState) {
        taskMeta.status = "awaiting_approval";
        taskMeta.pendingApproval = ui.approvalName;
        taskMeta.updatedAt = new Date().toISOString();
        saveActiveTask(taskMeta);
      }
      return {
        exitCode: 20,
        payload: {
          ok: false,
          event: "APPROVAL_NEEDED",
          task_id: taskMeta.task_id,
          approval: ui.approvalName,
          message: "检测到客户端审批/确认弹窗，已暂停。请本人核实处理后再运行 watch 恢复监听。",
        },
      };
    }

    const elapsedSec = Math.round((Date.now() - startTs) / 1000);
    if (ui.hasStop) {
      sawGenerating = true;
      stableTicks = 0;
      if (Date.now() - lastHeartbeatTs >= 10000) {
        logHeartbeat(`任务进行中 (${elapsedSec}s) | 模型=${ui.model || taskMeta.model} | 等待生成完成...`);
        lastHeartbeatTs = Date.now();
      }
      continue;
    }

    const currentReply = extractLatestReplyFromNodes(nodes, taskMeta.promptText || "");
    const hasNewCopyBtn = ui.copyReplyCount > (taskMeta.beforeCopyReplyCount || 0);
    const replyChanged =
      Boolean(currentReply) &&
      currentReply !== (taskMeta.beforeReplySnapshot || "") &&
      currentReply !== (taskMeta.promptText || "").trim();

    if ((sawGenerating || hasNewCopyBtn || replyChanged) && (currentReply || hasNewCopyBtn)) {
      if (currentReply === lastReply) {
        stableTicks++;
        if (stableTicks >= 2) {
          // 读回前只要允许 --allow-foreground 且开启复制，先确保 Gemini 处于前台聚焦（Chromium 仅聚焦文档允许 navigator.clipboard.write）
          if (opts.allowForeground && !opts.noCopy) {
            stateHolder.savedPrevHwnd = bringGeminiToFront(bin, win, session);
            await sleep(350);
            ({ snap, nodes } = readWindowSnapshot(bin, win, session, { fullOutput: true }));
            ui = analyzeUi(snap, nodes);
          }

          const extracted = await readLatestReplyHighFidelity(
            bin,
            win,
            session,
            nodes,
            ui,
            taskMeta.promptText || "",
            { useCopy: !opts.noCopy, allowForeground: opts.allowForeground }
          );

          if (stateHolder.savedPrevHwnd) {
            restoreWindowByHwnd(bin, stateHolder.savedPrevHwnd, session);
            stateHolder.savedPrevHwnd = null;
          }

          if (taskMeta.persistState) clearActiveTask();

          const payload = finalizeDelivery(
            {
              ok: true,
              event: "DONE",
              task_id: taskMeta.task_id,
              model: ui.model || taskMeta.model,
              mode: ui.currentMode !== "unknown" ? ui.currentMode : taskMeta.mode,
              chat: taskMeta.chat,
              inputMethod: taskMeta.inputMethod,
              readMethod: extracted.readMethod,
              clipboardRestored: extracted.clipboardRestored,
              clipboardState: extracted.clipboardState,
              contextFiles: taskMeta.contextFiles || [],
              attachedFiles: taskMeta.attachedFiles || [],
              elapsed_ms: Date.now() - startTs,
              reply: extracted.reply,
              ...(opts.debugTree ? { tree_markdown: snap.tree_markdown } : {}),
            },
            opts,
            taskMeta.task_id
          );
          return { exitCode: 0, payload };
        }
      } else {
        lastReply = currentReply;
        stableTicks = 0;
      }
    } else if (Date.now() - lastHeartbeatTs >= 10000) {
      logHeartbeat(`等待响应中 (${elapsedSec}s) | sawGenerating=${sawGenerating} | copyBtns=${ui.copyReplyCount}`);
      lastHeartbeatTs = Date.now();
    }
  }

  return {
    exitCode: 124,
    payload: {
      ok: false,
      event: "TIMEOUT",
      task_id: taskMeta.task_id,
      sawGenerating,
      lastReplyPreview: lastReply.slice(0, 300),
      elapsed_ms: Date.now() - startTs,
      message: `等待 Gemini 任务回复超时（${opts.timeoutSec}s）。如为异步任务请用 watch 续监，切勿盲目重发。`,
    },
  };
}

// ==================== CLI 解析与主入口 ====================
function parseCliArgs(argv) {
  const cmd = argv[0] && !argv[0].startsWith("-") ? argv[0] : "check";
  const opts = {
    cmd,
    prompt: "",
    promptFile: null,
    chat: "new",
    mode: "task",
    model: "Neon",
    modelExplicit: false,
    modeExplicit: false,
    contexts: [],
    attaches: [],
    maxContextBytes: 120_000,
    timeoutSec: 600,
    allowForeground: false,
    noCopy: false,
    outFile: null,
    taskId: null,
    force: false,
    json: false,
    debugTree: false,
  };

  for (let i = argv[0] === cmd ? 1 : 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--prompt":
      case "-p":
        opts.prompt = argv[++i] ?? "";
        break;
      case "--prompt-file":
        opts.promptFile = argv[++i] ?? "";
        break;
      case "--chat":
        opts.chat = (argv[++i] ?? "new").toLowerCase();
        break;
      case "--mode":
        opts.mode = (argv[++i] ?? "task").toLowerCase();
        opts.modeExplicit = true;
        break;
      case "--model":
        opts.model = argv[++i] ?? "Neon";
        opts.modelExplicit = true;
        break;
      case "--context":
      case "-c":
        opts.contexts.push(argv[++i] ?? "");
        break;
      case "--attach":
      case "-a":
        opts.attaches.push(argv[++i] ?? "");
        break;
      case "--max-context-bytes":
        opts.maxContextBytes = Number(argv[++i] ?? 120_000);
        break;
      case "--timeout":
        opts.timeoutSec = Number(argv[++i] ?? 600);
        break;
      case "--allow-foreground":
        opts.allowForeground = true;
        break;
      case "--no-copy":
        opts.noCopy = true;
        break;
      case "--out":
      case "-o":
        opts.outFile = argv[++i] ?? null;
        break;
      case "--task-id":
        opts.taskId = argv[++i] ?? null;
        break;
      case "--force":
        opts.force = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "--debug-tree":
        opts.debugTree = true;
        break;
      case "--help":
      case "-h":
        console.log(`Usage: node gemini_cua.mjs <check|ask|dispatch|watch|read|status|clear> [options]

核心参数:
  --prompt, -p <text>         任务或提问正文
  --prompt-file <path|->      从 UTF-8 文件或 stdin（传 -）读取多行提示词（拒绝符号链接与敏感凭据）
  --chat <new|current|temp>   对话策略（默认 new；current=当前任务续问；temp=临时对话）
  --mode <task|chat|keep>     客户端模式（默认 task；temp 对话自动跳过）
  --model <Neon|Carbon|Helium|*>  模型档位（默认锁定 Neon 并自动切换；* 表示不校验）
  --context, -c <path>        打包本地文本/代码文件或目录进提示词（可重复，自动过滤密钥）
  --attach, -a <path>         通过「+ 上传文件」上传附件（PDF/Excel/图片/大文件，可重复）
  --timeout <sec>             等待超时秒数（默认 600）
  --out, -o <path>            将完整回复落盘为 UTF-8 Markdown 文件
  --no-copy                   禁用复制按钮，强制纯 UIA 树直读（绝不触碰剪贴板）
  --allow-foreground          窗口被遮挡时允许短暂显露并自动归还原前台焦点
  --task-id <id>              watch / clear 指定的任务 ID
  --force                     clear 强制清锁
  --json                      输出结构化 JSON`);
        process.exit(0);
      default:
        throw new Error(`未知参数: ${a}`);
    }
  }

  // 临时对话不支持手动模型锁定与任务模式
  if (opts.chat === "temp") {
    if (!opts.modeExplicit) opts.mode = "chat";
    if (!opts.modelExplicit) opts.model = "*";
  }

  if (opts.promptFile) {
    if (opts.promptFile === "-") {
      opts.prompt = fs.readFileSync(0, "utf8").replace(/^\uFEFF/, "");
    } else {
      const resolvedPrompt = path.resolve(opts.promptFile);
      const stat = fs.lstatSync(resolvedPrompt);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`安全拦截：--prompt-file 仅允许普通本地文件（拒绝符号链接或目录）: ${resolvedPrompt}`);
      }
      if (SECRET_FILE_RE.test(path.basename(resolvedPrompt))) {
        throw new Error(`安全拦截：拒绝从敏感凭据文件读取 --prompt-file: ${resolvedPrompt}`);
      }
      opts.prompt = fs.readFileSync(resolvedPrompt, "utf8").replace(/^\uFEFF/, "");
    }
  }
  return opts;
}

function emitAndExit(obj, asJson, exitCode = 0) {
  if (asJson) {
    console.log(JSON.stringify(obj, null, 2));
  } else if (obj.ok && obj.reply !== undefined) {
    console.log(obj.reply);
  } else {
    console.log(JSON.stringify(obj, null, 2));
  }
  process.exit(exitCode);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.cmd === "status") {
    emitAndExit({ ok: true, event: "STATUS", active_task: loadActiveTask() }, true, 0);
    return;
  }

  if (opts.cmd === "clear") {
    const active = loadActiveTask();
    if (!active) {
      emitAndExit({ ok: true, event: "CLEAR", cleared: false }, true, 0);
      return;
    }
    if (opts.taskId && opts.taskId !== active.task_id) {
      emitAndExit({ ok: false, event: "ERROR", error: `任务 ID 不匹配（当前活跃：${active.task_id}）` }, true, 1);
      return;
    }
    if (!opts.taskId && !opts.force) {
      emitAndExit({ ok: false, event: "ERROR", error: "请传入匹配的 --task-id 或显式使用 --force 清锁。" }, true, 1);
      return;
    }
    clearActiveTask();
    emitAndExit({ ok: true, event: "CLEAR", cleared: true, task_id: active.task_id }, true, 0);
    return;
  }

  const bin = findCuaDriverBin();
  const session = `gemini-cua-${crypto.randomBytes(4).toString("hex")}`;
  const stateHolder = { savedPrevHwnd: null };

  try {
    const win = await getGeminiWindow(bin, { autoWake: opts.allowForeground });

    if (opts.cmd === "check") {
      let { snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 800 });
      if (snap.degraded && opts.allowForeground) {
        stateHolder.savedPrevHwnd = bringGeminiToFront(bin, win, session);
        await sleep(350);
        ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 800 }));
        restoreWindowByHwnd(bin, stateHolder.savedPrevHwnd, session);
        stateHolder.savedPrevHwnd = null;
      }
      const ui = analyzeUi(snap, nodes);
      emitAndExit(
        {
          ok: true,
          event: "CHECK_OK",
          version: "2.3.0",
          cuaDriverBin: bin,
          window: {
            pid: win.pid,
            window_id: win.window_id,
            title: win.title,
            minimized: Boolean(win.minimized),
            is_on_screen: Boolean(win.is_on_screen),
          },
          model: ui.model,
          mode: ui.currentMode,
          isEditorBlank: ui.isEditorBlank,
          editorTextLength: (ui.editorText || "").length,
          totalElements: ui.totalElements,
          truncated: ui.truncated,
          hasStop: ui.hasStop,
          hasSend: ui.hasSend,
          hasApproval: ui.hasApproval,
          hasUpsellDialog: ui.hasUpsellDialog,
          attachmentCount: ui.attachmentCount,
          degraded: ui.degraded,
          degradedReason: ui.degradedReason,
          active_task: loadActiveTask(),
        },
        true,
        0
      );
      return;
    }

    if (opts.cmd === "read") {
      let { snap, nodes } = readWindowSnapshot(bin, win, session, { fullOutput: true });
      // Chromium 仅在文档聚焦时允许按钮写入剪贴板，因此 allowForeground 且未禁用复制时主动短暂前置
      if (opts.allowForeground && (snap.degraded || !opts.noCopy)) {
        stateHolder.savedPrevHwnd = bringGeminiToFront(bin, win, session);
        await sleep(350);
        ({ snap, nodes } = readWindowSnapshot(bin, win, session, { fullOutput: true }));
      }
      const ui = analyzeUi(snap, nodes);
      const extracted = await readLatestReplyHighFidelity(bin, win, session, nodes, ui, "", {
        useCopy: !opts.noCopy,
        allowForeground: opts.allowForeground,
      });
      if (stateHolder.savedPrevHwnd) {
        restoreWindowByHwnd(bin, stateHolder.savedPrevHwnd, session);
        stateHolder.savedPrevHwnd = null;
      }
      const outObj = finalizeDelivery(
        {
          ok: Boolean(extracted.reply),
          event: extracted.reply ? "READ_OK" : "READ_EMPTY",
          model: ui.model,
          mode: ui.currentMode,
          hasStop: ui.hasStop,
          readMethod: extracted.readMethod,
          clipboardRestored: extracted.clipboardRestored,
          clipboardState: extracted.clipboardState,
          reply: extracted.reply,
          ...(opts.debugTree ? { tree_markdown: snap.tree_markdown } : {}),
        },
        opts,
        `read-${Date.now()}`
      );
      emitAndExit(outObj, opts.json, extracted.reply ? 0 : 1);
      return;
    }

    if (opts.cmd === "watch") {
      const active = loadActiveTask();
      if (!active) {
        throw new Error("当前没有活跃的异步任务（请先使用 dispatch 派发，或用 read 直接读取当前对话）。");
      }
      if (opts.taskId && opts.taskId !== active.task_id) {
        throw new Error(`--task-id 不匹配当前活跃任务（${active.task_id}）。`);
      }
      active.persistState = true;
      const watchRes = await watchUntilComplete(bin, win, session, active, opts, stateHolder);
      emitAndExit(watchRes.payload, opts.json || watchRes.exitCode !== 0, watchRes.exitCode);
      return;
    }

    if (opts.cmd !== "ask" && opts.cmd !== "dispatch") {
      throw new Error(`不支持的子命令: ${opts.cmd}（支持 check / ask / dispatch / watch / read / status / clear）`);
    }

    const basePrompt = (opts.prompt || "").trim();
    if (!basePrompt) {
      throw new Error(`${opts.cmd} 必须提供 --prompt 或 --prompt-file。`);
    }

    if (opts.cmd === "dispatch") {
      const occupied = loadActiveTask();
      if (occupied) {
        emitAndExit(
          {
            ok: false,
            event: "BUSY",
            active_task: occupied,
            message: "已有活跃异步任务占用，请先 watch 完成或 clear 清锁后再派发。",
          },
          true,
          1
        );
        return;
      }
    }

    // 预打包 --context 与校验 --attach（在触碰任何窗口之前先完成安全校验）
    const contextPack =
      opts.contexts.length > 0 ? collectContextFiles(opts.contexts, opts.maxContextBytes) : null;
    const attachPaths = validateAttachPaths(opts.attaches);
    const fullPrompt = buildFinalPrompt(basePrompt, contextPack);

    const taskId = `gcua-${crypto.randomBytes(6).toString("hex")}`;
    const startTs = Date.now();

    // 1. 初始体检（窗口被遮挡且开启 --allow-foreground 时短暂显露获取新鲜 UIA 树）
    let { snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 1000 });
    let ui = analyzeUi(snap, nodes);

    if (ui.degraded && opts.allowForeground) {
      stateHolder.savedPrevHwnd = bringGeminiToFront(bin, win, session);
      await sleep(350);
      ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 1000 }));
      ui = analyzeUi(snap, nodes);
    }

    // 若入口处残留订阅升级拦截弹窗（如人工点过 Carbon 忘记关），自动点「以后再说」自愈
    if (ui.hasUpsellDialog && opts.allowForeground && ui.nodes.upsellDismissBtn?.token) {
      logHeartbeat(`检测到残留升级弹窗「${ui.upsellTitle || "升级提示"}」，正在自动点击「${ui.nodes.upsellDismissBtn.name}」关闭...`);
      try {
        clickToken(bin, win, session, ui.nodes.upsellDismissBtn.token, true);
        await sleep(500);
        ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 1000 }));
        ui = analyzeUi(snap, nodes);
      } catch {}
    }

    if (ui.hasApproval) {
      emitAndExit(
        {
          ok: false,
          event: "APPROVAL_NEEDED",
          approval: ui.approvalName,
          message: "检测到客户端审批/确认弹窗，已暂停操作，请本人核实。",
        },
        true,
        20
      );
      return;
    }
    if (ui.hasStop) {
      throw new Error("Gemini 客户端当前正在生成回答，请等待完成后重试。");
    }
    if (!ui.isEditorBlank && opts.chat === "current") {
      throw new Error(`输入框存在未发送草稿（"${ui.editValueTrim.slice(0, 40)}"），已保护草稿并中止。`);
    }

    // 2. 对话路由：new / temp / current
    if (opts.chat === "temp") {
      if (!ui.nodes.tempChatBtn?.token && ui.nodes.newChatBtn?.token) {
        clickToken(bin, win, session, ui.nodes.newChatBtn.token, opts.allowForeground);
        await sleep(900);
        ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 500 }));
        ui = analyzeUi(snap, nodes);
      }
      if (!ui.nodes.tempChatBtn?.token) {
        throw new Error("未找到「开启临时对话」按钮。");
      }
      clickToken(bin, win, session, ui.nodes.tempChatBtn.token, opts.allowForeground);
      await sleep(900);
      ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 500 }));
      ui = analyzeUi(snap, nodes);
    } else if (opts.chat === "new") {
      // 只有真正空白、无发送按钮、无残留草稿、无历史复制按钮且存在任务切换按钮时才视作干净首页；否则强制点「发起新对话」清场
      const alreadyFreshHome =
        ui.isEditorBlank &&
        !ui.hasSend &&
        ui.attachmentCount === 0 &&
        Boolean(ui.nodes.editNode?.token) &&
        ui.copyReplyCount === 0 &&
        Boolean(ui.nodes.taskModeBtn);
      if (!alreadyFreshHome && ui.nodes.newChatBtn?.token) {
        clickToken(bin, win, session, ui.nodes.newChatBtn.token, opts.allowForeground);
        await sleep(900);
        ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 800 }));
        ui = analyzeUi(snap, nodes);
      }
      // 若处于 /app 空白首页且仍挂有上次遗留的附件芯片，逐个点掉其 close 按钮彻底清场
      for (let clearTry = 0; clearTry < 10 && ui.nodes.removeAttachBtns?.length > 0; clearTry++) {
        const chipBtn = ui.nodes.removeAttachBtns[0];
        if (!chipBtn?.token) break;
        try {
          clickToken(bin, win, session, chipBtn.token, opts.allowForeground);
        } catch {
          break;
        }
        await sleep(300);
        ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 800 }));
        ui = analyzeUi(snap, nodes);
      }
    }

    // 3. 切换「任务」或「对话」模式
    if (opts.mode === "task" && ui.currentMode !== "task" && ui.nodes.taskModeBtn?.token) {
      clickToken(bin, win, session, ui.nodes.taskModeBtn.token, opts.allowForeground);
      await sleep(700);
      ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 500 }));
      ui = analyzeUi(snap, nodes);
    } else if (opts.mode === "chat" && ui.currentMode !== "chat" && ui.nodes.chatModeBtn?.token) {
      clickToken(bin, win, session, ui.nodes.chatModeBtn.token, opts.allowForeground);
      await sleep(700);
      ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 500 }));
      ui = analyzeUi(snap, nodes);
    }

    // 4. 校验并自动切换模型（默认 Neon；支持 Helium / Neon / Carbon）
    ({ snap, nodes } = await ensureModelSelected(bin, win, session, opts.model, opts.allowForeground));
    ui = analyzeUi(snap, nodes);

    // 5. 若传了 --attach，逐个上传本地附件
    if (attachPaths.length > 0) {
      await attachLocalFiles(bin, win, session, attachPaths, opts.allowForeground);
      ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 500 }));
      ui = analyzeUi(snap, nodes);
    }

    if (!ui.nodes.editNode?.token) {
      throw new Error("未定位到「为 Gemini 输入提示」输入框，请确认 Gemini 已登录且处于主界面。");
    }

    const beforeCopyReplyCount = ui.copyReplyCount;
    const beforeReplySnapshot = extractLatestReplyFromNodes(nodes, "");

    // 6. 写入提示词并读回验证（支持多行长文本与 Chromium 富文本子节点校验）
    if (opts.allowForeground && !stateHolder.savedPrevHwnd && (/[\r\n]/.test(fullPrompt) || fullPrompt.length > 300)) {
      stateHolder.savedPrevHwnd = bringGeminiToFront(bin, win, session);
      await sleep(250);
    }
    let inputResult = await setEditorText(
      bin,
      win,
      session,
      ui.nodes.editNode.token,
      fullPrompt,
      opts.allowForeground
    );
    await sleep(600);
    ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 1000 }));
    ui = analyzeUi(snap, nodes);

    if (!isPromptVerifiedInUi(ui, snap, fullPrompt)) {
      if (opts.allowForeground && ui.nodes.editNode?.token) {
        inputResult = await pasteTextIntoEditor(bin, win, session, ui.nodes.editNode.token, fullPrompt);
        await sleep(600);
        ({ snap, nodes } = readWindowSnapshot(bin, win, session, { maxElements: 1000 }));
        ui = analyzeUi(snap, nodes);
      }
      if (!isPromptVerifiedInUi(ui, snap, fullPrompt)) {
        throw new Error(
          `写入提示词后读回不一致（窗口可能被遮挡，可保持窗口可见或追加 --allow-foreground 重试）。hasSend=${ui.hasSend}，当前输入框预览="${(ui.editorText || ui.editValueTrim).slice(0, 40)}"`
        );
      }
    }

    // 7. 点击「发送」，确认发出后立刻归还原前台焦点
    if (!ui.nodes.sendBtn?.token) {
      throw new Error("写入提示词后未找到「发送」按钮。");
    }
    clickToken(bin, win, session, ui.nodes.sendBtn.token, opts.allowForeground);
    await sleep(700);
    if (stateHolder.savedPrevHwnd) {
      restoreWindowByHwnd(bin, stateHolder.savedPrevHwnd, session);
      stateHolder.savedPrevHwnd = null;
    }

    const taskMeta = {
      task_id: taskId,
      status: "running",
      pid: Number(win.pid),
      window_id: Number(win.window_id),
      chat: opts.chat,
      mode: ui.currentMode !== "unknown" ? ui.currentMode : opts.mode,
      model: ui.model || opts.model,
      inputMethod: inputResult.method,
      promptText: basePrompt,
      beforeCopyReplyCount,
      beforeReplySnapshot,
      contextFiles: contextPack ? contextPack.included.map((f) => f.relativePath) : [],
      skippedContextFiles: contextPack ? contextPack.skipped : [],
      attachedFiles: attachPaths,
      startedAtMs: startTs,
      createdAt: new Date(startTs).toISOString(),
      updatedAt: new Date().toISOString(),
      persistState: opts.cmd === "dispatch",
    };

    if (opts.cmd === "dispatch") {
      saveActiveTask(taskMeta);
      emitAndExit(
        {
          ok: true,
          event: "DISPATCHED",
          task_id: taskId,
          model: taskMeta.model,
          mode: taskMeta.mode,
          chat: taskMeta.chat,
          inputMethod: taskMeta.inputMethod,
          contextFiles: taskMeta.contextFiles,
          attachedFiles: taskMeta.attachedFiles,
          note: "任务已派发给桌面端 Gemini，请用 watch --task-id <id> 续监并读回完整结果。",
        },
        true,
        0
      );
      return;
    }

    // ask 模式：同步长等待 + 心跳 + 高保真读回
    logHeartbeat(`任务已发送 (${taskId}) | 模式=${taskMeta.mode} | 模型=${taskMeta.model} | 超时=${opts.timeoutSec}s`);
    const watchRes = await watchUntilComplete(bin, win, session, taskMeta, opts, stateHolder);
    emitAndExit(watchRes.payload, opts.json || watchRes.exitCode !== 0, watchRes.exitCode);
  } finally {
    if (stateHolder.savedPrevHwnd) {
      restoreWindowByHwnd(bin, stateHolder.savedPrevHwnd, session);
    }
    try {
      callCuaTool(bin, "end_session", { session }, 5000);
    } catch {}
  }
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      ok: false,
      event: "ERROR",
      error: err instanceof Error ? err.message : String(err),
    })
  );
  process.exit(1);
});
