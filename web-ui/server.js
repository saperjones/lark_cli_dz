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
// Call claude's Node.js entry point directly (avoids cmd.exe encoding issues)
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
