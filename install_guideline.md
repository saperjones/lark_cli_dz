# DZ-Lark 自动安装指南

> 本文档面向 AI Agent（如 Claude Code）。按章节顺序执行，遇到需要用户在浏览器操作的步骤，提取 URL 发给用户并后台轮询等待完成，再继续下一步。

---

## 前提条件

确认以下工具已安装，否则提示用户先安装：

- **Node.js & npm**（`node --version` 应 >= 18）
- **Claude Code CLI**（`claude --version`，需已完成 claude.ai OAuth 登录）
- 网络代理（中国大陆需要，GitHub 下载需走代理）

---

## 第一步：获取项目源码

```bash
# 方式一：从 npm 安装（推荐，无需 Go/Python）
npm install -g @larksuite/cli

# 方式二：从源码安装（需要 Go v1.23+ 和 Python3）
git clone https://github.com/larksuite/cli.git
cd cli
make install
```

安装 Skills（必需，AI Agent 使用）：

```bash
npx skills add larksuite/cli -y -g
```

验证安装：

```bash
lark-cli --version
```

---

## 第二步：创建 Web UI 目录

在项目根目录（或任意目录）创建 `web-ui/` 文件夹，写入以下两个文件。

### web-ui/server.js

```javascript
'use strict';
const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const PORT = 3799;
const LARK_CLI = path.join(
  process.env.APPDATA || '',
  'npm', 'node_modules', '@larksuite', 'cli', 'scripts', 'run.js'
);
// Call claude's Node.js entry point directly (avoids cmd.exe encoding issues on Windows)
const CLAUDE_JS = path.join(
  process.env.APPDATA || '',
  'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'
);

// ── lark-cli executor ────────────────────────────────────────────────────────

function runLarkCli(args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    for (const arg of args) {
      if (/[;&|`$<>]/.test(arg)) {
        return resolve({ ok: false, output: `Blocked unsafe characters in: ${arg}` });
      }
    }
    let output = '';
    const proc = spawn('node', [LARK_CLI, ...args], {
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      timeout: timeoutMs,
    });
    proc.stdout.on('data', d => { output += d.toString(); });
    proc.stderr.on('data', d => { output += d.toString(); });
    proc.on('close', code => resolve({ ok: code === 0, output: output.trim(), exitCode: code }));
    proc.on('error', err => resolve({ ok: false, output: `Error: ${err.message}` }));
  });
}

function parseArgs(str) {
  const args = [];
  let cur = '', inS = false, inD = false;
  for (const c of str) {
    if (c === "'" && !inD) { inS = !inS; continue; }
    if (c === '"' && !inS) { inD = !inD; continue; }
    if (c === ' ' && !inS && !inD) { if (cur) { args.push(cur); cur = ''; } continue; }
    cur += c;
  }
  if (cur) args.push(cur);
  return args;
}

// ── Claude CLI helpers (uses existing Claude Code OAuth auth) ─────────────────

// Spawn claude directly via Node.js (avoids Windows cmd.exe encoding issues)
function spawnClaude(extraArgs, stdinContent, timeoutMs) {
  return new Promise((resolve, reject) => {
    const args = [CLAUDE_JS, '-p', '--no-session-persistence', ...extraArgs];
    const proc = spawn(process.execPath, args, {
      timeout: timeoutMs,
      cwd: __dirname,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    let out = '', err = '';
    proc.stdout.on('data', d => { out += d.toString(); });
    proc.stderr.on('data', d => { err += d.toString(); });
    proc.on('close', code => resolve({ out, err, code }));
    proc.on('error', e => reject(e));
    if (stdinContent) {
      proc.stdin.write(Buffer.from(stdinContent, 'utf8'));
    }
    proc.stdin.end();
  });
}

// Call claude -p and return final result text (non-streaming)
async function callClaudeJson(stdinPrompt) {
  const { out } = await spawnClaude(
    ['--output-format', 'json', '--verbose'],
    stdinPrompt,
    60000
  ).catch(() => ({ out: '' }));

  // --output-format json returns a single JSON array of all events
  try {
    const events = JSON.parse(out.trim());
    const result = events.find(e => e.type === 'result');
    if (result) return result.result || '';
  } catch {}
  return out.trim();
}

// Call claude -p with streaming — calls onChunk(text) for each text delta
function callClaudeStream(stdinPrompt, onChunk) {
  return new Promise((resolve) => {
    const args = [CLAUDE_JS, '-p', '--no-session-persistence',
      '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
    const proc = spawn(process.execPath, args, {
      timeout: 120000,
      cwd: __dirname,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    });

    let buf = '';
    proc.stdout.on('data', d => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (
            ev.type === 'stream_event' &&
            ev.event?.type === 'content_block_delta' &&
            ev.event?.delta?.type === 'text_delta'
          ) {
            onChunk(ev.event.delta.text);
          }
        } catch {}
      }
    });
    proc.stderr.on('data', () => {});
    proc.on('close', resolve);
    proc.on('error', resolve);
    proc.stdin.write(Buffer.from(stdinPrompt, 'utf8'));
    proc.stdin.end();
  });
}

// ── Prompts ───────────────────────────────────────────────────────────────────

const PLAN_SYSTEM = `You are a Feishu/Lark CLI assistant. Given a user's natural language request, output ONLY a valid JSON array of lark-cli commands to run (no other text, no markdown fences).

## EXACT available commands (only use these, do not invent others):

### Auth
- auth status
- auth login --recommend --no-wait
- auth list

### Calendar
- calendar +agenda
- calendar +agenda --date YYYY-MM-DD

### IM / Messages
- im +messages-send --chat-id oc_xxx --text "..."
- im +chat-messages-list --chat-id oc_xxx --page-size 20
- im chats list

### Docs (cloud documents)
- docs +search --query "keyword" --page-size 10
- docs +create --title "Title" --markdown "# content"
- docs +fetch --url "https://..."
- docs +update --url "https://..." --markdown "# new content"

### Drive (cloud storage files)
- drive +upload --path /local/file.txt
- drive +download --url "https://..."
- drive metas batch_query --body '{"request_docs":[{"doc_token":"xxx","doc_type":"doc"}]}'

### Sheets (spreadsheets)
- sheets +read --url "https://..."
- sheets +create --title "Title"
- sheets +append --url "https://..." --values '[["a","b"]]'

### Base (多维表格 / Bitable)
- base +records-list --url "https://..."
- base +record-create --url "https://..." --fields '{"Name":"value"}'

### Tasks
- task +get-my-tasks
- task +create --title "Task title"
- task +complete --task-id xxx

### Mail
- mail +triage --page-size 10
- mail +send --to user@example.com --subject "Subject" --body "Body"

### Contact
- contact +get-user            ← get my own info
- contact +search-user --query "name or email"

### Wiki
- wiki spaces list
- wiki nodes list --space-id xxx

### Video Conference
- vc records search --query "keyword"

### Schema (inspect any API)
- schema docs.documents.list
- schema im.messages.create

## Rules:
1. NEVER use commands not listed above (e.g. "drive files list" does NOT exist)
2. For "recent documents / files", use: docs +search --query "" --page-size 10
3. If no command needed (general question about capabilities), output: []
4. Respond to errors by suggesting the correct fix in the summary

Output format — JSON array only, no extra text:
[{"command":"<exact subcommand and args>","reason":"<brief why in same language as user>"}]`;

const SUMMARY_SYSTEM = `You are a helpful Feishu/Lark assistant. The user asked a question and I ran some lark-cli commands to answer it. Please summarize the results naturally, in the same language as the user's question. Be concise and helpful. If results are empty, say so clearly.`;

// ── Chat endpoint ─────────────────────────────────────────────────────────────

async function handleChat(req, res) {
  let body = '';
  req.on('data', c => body += c);
  await new Promise(r => req.on('end', r));

  let userMessage;
  try { userMessage = JSON.parse(body).message; } catch {}
  if (!userMessage) { res.writeHead(400); res.end('Missing message'); return; }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });

  const send = obj => { if (!res.destroyed) res.write(`data: ${JSON.stringify(obj)}\n\n`); };

  try {
    // ── Step 1: Plan — ask Claude which commands to run ──
    send({ type: 'status', text: '正在分析请求…' });

    const planPrompt = `${PLAN_SYSTEM}\n\nUser request: "${userMessage}"\n\nOutput ONLY the JSON array of commands (or [] if none needed).`;
    const planResult = await callClaudeJson(planPrompt);

    let commands = [];
    try {
      const match = planResult.match(/\[[\s\S]*\]/);
      if (match) commands = JSON.parse(match[0]);
    } catch {}

    // ── Step 2: Execute each command ──
    const results = [];
    for (const item of commands) {
      const cmd = (item.command || '').trim();
      const reason = item.reason || '';
      if (!cmd) continue;

      send({ type: 'tool_call', command: cmd, reason });

      const args = parseArgs(cmd);
      const isAuth = args[0] === 'config' || args[0] === 'auth';
      const result = await runLarkCli(args, isAuth ? 300000 : 30000);

      send({ type: 'tool_result', output: result.output, ok: result.ok });
      results.push({ command: cmd, output: result.output, ok: result.ok });
    }

    // ── Step 3: Stream summary ──
    const resultsText = results.length === 0
      ? '(no commands were run — answer from general knowledge)'
      : results.map(r => `$ lark-cli ${r.command}\n${r.output}`).join('\n\n');

    const summaryPrompt = `${SUMMARY_SYSTEM}\n\nUser asked: "${userMessage}"\n\nCommand results:\n${resultsText}\n\nPlease summarize the results for the user.`;

    await callClaudeStream(summaryPrompt, text => {
      send({ type: 'text', text });
    });

    send({ type: 'done' });
  } catch (err) {
    send({ type: 'error', text: `错误: ${err.message}` });
  }

  res.end();
}

// ── Direct CLI endpoint ───────────────────────────────────────────────────────

function handleRun(req, res) {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    let args;
    try {
      const cmd = JSON.parse(body).command.trim().replace(/^lark-cli\s*/, '');
      args = parseArgs(cmd);
    } catch { res.writeHead(400); res.end('Invalid request'); return; }

    const isAuth = args[0] === 'config' || args[0] === 'auth';
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Transfer-Encoding': 'chunked' });

    const proc = spawn('node', [LARK_CLI, ...args], {
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      timeout: isAuth ? 600000 : 30000,
    });
    proc.stdout.on('data', d => res.write(d));
    proc.stderr.on('data', d => res.write(d));
    proc.on('close', code => { if (code !== 0) res.write(`\n[Exit code: ${code}]`); res.end(); });
    proc.on('error', err => { res.write(`\nError: ${err.message}`); res.end(); });
  });
}

// ── HTTP server ───────────────────────────────────────────────────────────────

http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (req.method === 'POST' && req.url === '/api/chat') return handleChat(req, res);
  if (req.method === 'POST' && req.url === '/api/run')  return handleRun(req, res);

  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    return;
  }
  res.writeHead(404); res.end('Not found');
}).listen(PORT, '127.0.0.1', () => {
  console.log(`Lark CLI Web UI  →  http://127.0.0.1:${PORT}`);
});
```

### web-ui/index.html

> 直接从本项目的 `web-ui/index.html` 复制，该文件已包含完整的 DZ-Lark 前端（约 780 行）。

---

## 第三步：配置飞书应用

> 此步骤需要用户在浏览器配合完成。AI Agent 执行方式：后台运行命令，提取输出中的 URL 发给用户，等待进程自动退出（配置成功后退出码为 0）。

```bash
# 在后台运行，等待输出 URL
node "$APPDATA/npm/node_modules/@larksuite/cli/scripts/run.js" config init --new
```

输出示例：
```
打开以下链接配置应用:
  https://open.feishu.cn/page/cli?user_code=XXXX-XXXX&lpv=1.0.0&ocv=1.0.0&from=cli
等待配置应用...
OK: 应用配置成功! App ID: cli_xxxxxxxxxxxxxxxx
```

**关键细节：**
- 等待 `OK: 应用配置成功!` 字样出现后再继续（进程会自动退出）
- 如果提前 kill 进程，新应用凭证不会写入配置，需重新执行此步骤
- 在飞书开放者平台创建应用后，确保应用已启用（"应用状态"为已启用）

---

## 第四步：一次性授权所有 scope

> 同样需要用户在浏览器配合。使用两步 device-flow 授权：先获取 URL，再后台轮询。

**步骤 4a：获取授权 URL**

```bash
node "$APPDATA/npm/node_modules/@larksuite/cli/scripts/run.js" auth login --recommend --no-wait
```

输出为 JSON，提取 `verification_url` 字段发给用户，同时保存 `device_code` 字段。

**步骤 4b：后台轮询等待用户完成授权**

```bash
# 将 <DEVICE_CODE> 替换为上一步的 device_code 值
node "$APPDATA/npm/node_modules/@larksuite/cli/scripts/run.js" auth login --device-code "<DEVICE_CODE>"
```

等待输出 `OK: 登录成功!` 后继续。

**步骤 4c：追加 search:docs:read scope（文档搜索必需）**

```bash
# 再次获取新的 URL（search:docs:read 需单独授权）
node "$APPDATA/npm/node_modules/@larksuite/cli/scripts/run.js" auth login --scope "search:docs:read" --no-wait
```

同样提取 `verification_url` 发给用户，轮询 device_code 等待完成。

**验证授权状态：**

```bash
node "$APPDATA/npm/node_modules/@larksuite/cli/scripts/run.js" auth status
```

确认 `tokenStatus` 为 `valid` 且 scope 列表包含 `search:docs:read`。

---

## 第五步：启动 Web UI 服务器

```bash
cd web-ui
node server.js
```

访问 http://127.0.0.1:3799 即可使用 DZ-Lark。

---

## 常见问题排查

### Windows 上 lark-cli 安装超时 / GitHub 下载失败

npm 安装时会从 GitHub Releases 下载 Go 二进制。中国大陆需要代理：

```bash
# 设置代理后重新安装（以 Clash 为例，端口 7890）
set HTTPS_PROXY=http://127.0.0.1:7890
npm install -g @larksuite/cli
```

如果 npm 安装成功但二进制下载失败，用 curl 手动下载：

```bash
# 查看需要下载的版本（在 postinstall 报错中找 URL）
curl --proxy http://127.0.0.1:7890 -L "https://github.com/larksuite/cli/releases/..." -o lark-cli.exe
# 将 .exe 放到 npm 全局 bin 目录
```

### 应用报错 "The specified app is not enabled"

新建的飞书应用默认未启用。解决方式：
1. 进入[飞书开放平台](https://open.feishu.cn/app)
2. 找到对应应用 → **版本管理与发布** → 创建版本 → 发布

### `search:docs:read` 授权失败

此 scope 需要在飞书开发者后台的**权限管理**中先配置，否则即使 auth login 成功也无法生效：
1. 飞书开放平台 → 应用 → 权限管理
2. 搜索 `search:docs:read` → 申请权限
3. 重新执行步骤 4c

### Windows 上中文乱码 / spawn 错误

server.js 使用 `process.execPath`（node.exe）直接调用 `CLAUDE_JS`（cli.js），**不经过 cmd.exe**，避免了 Windows 编码问题。如果修改代码时遇到此问题：

- **不要**用 `spawn('claude', ...)` —— claude 是 .cmd 文件，Node.js 在 Windows 上无法直接 spawn
- **不要**用 `spawn('cmd', ['/c', 'claude', ...])` —— cmd.exe 管道会导致 UTF-8 中文乱码
- **正确做法**：`spawn(process.execPath, [CLAUDE_JS, '-p', ...])` 并用 `Buffer.from(text, 'utf8')` 写 stdin

---

## 架构说明

```
用户浏览器
    │
    │ HTTP (localhost:3799)
    ▼
web-ui/server.js
    ├── POST /api/chat  →  AI 模式
    │       ├── 1. callClaudeJson()   调用 claude -p --output-format json
    │       │       解析返回的 JSON 数组，找 {type:"result"} 得到命令列表
    │       ├── 2. runLarkCli()       执行每条 lark-cli 命令，SSE 推送结果
    │       └── 3. callClaudeStream() 调用 claude -p --output-format stream-json
    │               解析 NDJSON stream_event，流式推送总结文本
    │
    └── POST /api/run   →  CLI 直接模式
            runLarkCli() 执行命令，chunked 响应返回输出

claude CLI 使用 Claude Code 已有的 OAuth token
（~/.claude/.credentials.json），无需单独配置 API Key
```
