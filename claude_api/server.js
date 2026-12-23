'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { join } = require('path');
const { spawn, execFile } = require('child_process');

const PORT = 8099;
const FETCH_CAPTIONS = process.env.FETCH_CAPTIONS === 'true';
const CAPTION_LANGS = process.env.CAPTION_LANGS || 'en.*';
const CLEAN_JSON = process.env.CLEAN_JSON !== 'false';
// off: nothing extra. summary: one line per request. full: also the complete request, reply and prompt text.
const LOG_MODE = ['summary', 'full'].includes(process.env.LOG_MODE) ? process.env.LOG_MODE : 'off';
const MAX_LOGGED_CHARS = 50000;
const MAX_TRANSCRIPT_CHARS = 60000;
const MAX_VIDEOS = 3;
// Only YouTube links are matched, and yt-dlp is given a URL rebuilt from the 11-character video id.
const YOUTUBE_RE = /(?:https?:\/\/)?(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:[^\s]*&)?v=|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/g;
const FETCH_INSTAGRAM = process.env.FETCH_INSTAGRAM === 'true';
const INSTAGRAM_COOKIES = process.env.INSTAGRAM_COOKIES_FILE || '/config/instagram_cookies.txt';
// Post and reel links only; yt-dlp is given a URL rebuilt from the link kind and shortcode.
const INSTAGRAM_RE = /instagram\.com\/(?:[\w.]+\/)?(reels?|p|tv)\/([\w-]+)/gi;
const FETCH_FACEBOOK = process.env.FETCH_FACEBOOK === 'true';
const FACEBOOK_COOKIES = process.env.FACEBOOK_COOKIES_FILE || '/config/facebook_cookies.txt';
const CONNECTORS_FILE = process.env.CONNECTORS_FILE || '/config/connectors.json';
// Reel and video links only. Each entry rebuilds the URL given to yt-dlp from the id it matched.
const FACEBOOK_LINKS = [
  [/facebook\.com\/share\/([rv])\/([\w-]+)/gi, (m) => `https://www.facebook.com/share/${m[1].toLowerCase()}/${m[2]}/`],
  [/facebook\.com\/reel\/(\d+)/gi, (m) => `https://www.facebook.com/reel/${m[1]}`],
  [/facebook\.com\/watch\/?\?(?:[^\s]*&)?v=(\d+)/gi, (m) => `https://www.facebook.com/watch/?v=${m[1]}`],
  [/facebook\.com\/[\w.-]+\/videos\/(?:[^\/\s]+\/)?(\d+)/gi, (m) => `https://www.facebook.com/watch/?v=${m[1]}`],
  [/fb\.watch\/([\w-]+)/gi, (m) => `https://fb.watch/${m[1]}/`],
];
// Requests under /voice/ get replies written for speaking. These replace Claude Code's own coding-focused system prompt.
const VOICE_RULES =
  process.env.VOICE_INSTRUCTIONS ||
  'You are a voice assistant in a home, and everything you write is read aloud by a text-to-speech engine. ' +
    'Answer in one or two short, natural sentences unless asked for more detail. ' +
    'Use plain spoken language only: no markdown, lists, headings, emoji, code or URLs. ' +
    'Write numbers and units the way they are said. Reply in the language the user speaks.';
const VOICE_MEMORY_MS = Number(process.env.VOICE_MEMORY_MINUTES || 0) * 60000;
const API_TOKEN = process.env.API_TOKEN;
const DEFAULT_MODEL = process.env.DEFAULT_MODEL || '';
const TIMEOUT_MS = Number(process.env.TIMEOUT_SECONDS || 120) * 1000;
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 1);
// Images and PDFs arrive as base64 inside the request, so this has to be generous. It is also Claude's own request limit.
const MAX_BODY = 32 * 1024 * 1024;

let running = 0;
const queue = [];

function log(msg) {
  console.log(`[claude_api] ${msg}`);
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

function authorized(req) {
  // OpenAI clients send "Authorization: Bearer", Anthropic clients send "x-api-key".
  const header = req.headers['authorization'] || req.headers['x-api-key'] || '';
  const given = Buffer.from(String(header).replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(API_TOKEN);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        // The rest is read but dropped: closing the connection here would hide the 413 from the client.
        chunks = [];
        reject(Object.assign(new Error(`body too large (the limit is ${MAX_BODY / 1024 / 1024} MB)`), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (size > MAX_BODY) return;
      req.rawBody = Buffer.concat(chunks).toString('utf8');
      resolve(req.rawBody);
    });
    req.on('error', reject);
  });
}

function vttToText(vtt) {
  const lines = [];
  for (const raw of vtt.split(/\r?\n/)) {
    const line = raw.replace(/<[^>]+>/g, '').trim();
    if (!line || line === 'WEBVTT' || /^(Kind|Language|NOTE)\b/.test(line) || line.includes('-->')) continue;
    // Auto-generated captions repeat each line across overlapping cues.
    if (lines[lines.length - 1] !== line) lines.push(line);
  }
  return lines.join(' ');
}

async function fetchCaptions(id) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'yt-'));
  try {
    const args = [
      '--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', CAPTION_LANGS,
      '--sub-format', 'vtt', '--no-playlist', '-o', join(dir, '%(id)s'), '--',
      `https://www.youtube.com/watch?v=${id}`,
    ];
    await new Promise((resolve, reject) => {
      execFile('yt-dlp', args, { timeout: 30000, cwd: dir }, (err, stdout, stderr) => {
        if (err) reject(new Error(String(stderr || err.message).trim().split('\n').pop()));
        else resolve();
      });
    });
    const file = fs.readdirSync(dir).filter((f) => f.endsWith('.vtt')).sort()[0];
    if (!file) throw new Error('no captions available');
    return vttToText(fs.readFileSync(join(dir, file), 'utf8')).slice(0, MAX_TRANSCRIPT_CHARS);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The caption is the text the author wrote under the post; these sites have no subtitle track for what is said in the video.
// site is 'Instagram' or 'Facebook'.
async function fetchPostCaption(url, cookiesFile, site) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'cap-'));
  try {
    const args = ['--skip-download', '--no-playlist', '--print', 'description'];
    if (fs.existsSync(cookiesFile)) {
      // yt-dlp rewrites its cookie file, so it gets a throwaway copy.
      const copy = join(dir, 'cookies.txt');
      fs.copyFileSync(cookiesFile, copy);
      args.push('--cookies', copy);
    }
    args.push('--', url);
    const stdout = await new Promise((resolve, reject) => {
      execFile('yt-dlp', args, { timeout: 30000, cwd: dir, maxBuffer: 4 * 1024 * 1024 }, (err, out, stderr) => {
        if (!err) return resolve(out);
        let msg = String(stderr || err.message).trim().split('\n').pop();
        if (/login|log in|cookie|rate-limit|empty media|private/i.test(msg)) {
          msg += ` (${site} may need a login: see "${site} links" in the add-on documentation)`;
        }
        reject(new Error(msg));
      });
    });
    const text = stdout.trim();
    if (!text || text === 'NA') throw new Error('the post has no caption');
    return text.slice(0, MAX_TRANSCRIPT_CHARS);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Claude cannot watch video, so the captions of any YouTube links, and the post captions of any Instagram or Facebook
// links, found in the prompt are appended to it.
async function withTranscripts(prompt) {
  const jobs = [];
  if (FETCH_CAPTIONS) {
    for (const m of prompt.matchAll(YOUTUBE_RE)) {
      jobs.push({ key: `yt:${m[1]}`, url: `https://www.youtube.com/watch?v=${m[1]}`, what: 'Transcript', run: () => fetchCaptions(m[1]) });
    }
  }
  if (FETCH_INSTAGRAM) {
    for (const m of prompt.matchAll(INSTAGRAM_RE)) {
      const kind = m[1].toLowerCase() === 'reels' ? 'reel' : m[1].toLowerCase();
      const url = `https://www.instagram.com/${kind}/${m[2]}/`;
      jobs.push({ key: `ig:${m[2]}`, url, what: 'Caption', run: () => fetchPostCaption(url, INSTAGRAM_COOKIES, 'Instagram') });
    }
  }
  if (FETCH_FACEBOOK) {
    for (const [re, build] of FACEBOOK_LINKS) {
      for (const m of prompt.matchAll(re)) {
        const url = build(m);
        jobs.push({ key: `fb:${m[m.length - 1]}`, url, what: 'Caption', run: () => fetchPostCaption(url, FACEBOOK_COOKIES, 'Facebook') });
      }
    }
  }
  const unique = [...new Map(jobs.map((j) => [j.key, j])).values()].slice(0, MAX_VIDEOS);
  if (unique.length === 0) return prompt;
  const parts = [];
  for (const job of unique) {
    try {
      const text = await job.run();
      log(`${job.what.toLowerCase()} ok for ${job.key} (${text.length} chars)`);
      parts.push(`[${job.what} of ${job.url}]\n${text}`);
    } catch (e) {
      log(`${job.what.toLowerCase()} failed for ${job.key}: ${e.message}`);
      parts.push(`[${job.what} of ${job.url} could not be fetched: ${e.message}]`);
    }
  }
  return `${prompt}\n\n${parts.join('\n\n')}`;
}

// Added to requests that ask for JSON, so the reply needs less cleaning up afterwards.
const JSON_REQUEST_RE = /(respond|reply|return|output|answer|format)[^.\n]{0,60}json|json (object|format|only)|schema\.org/i;
const RECIPE_REQUEST_RE = /schema\.org\/recipe/i;
// Appended to the end of the prompt itself: Claude follows it there more reliably than in a system prompt.
const JSON_RULE =
  '[Output format] Reply with one single raw JSON value only: no markdown code fences, no text before or after the JSON, ' +
  'no explanations or notes.';
const RECIPE_RULE =
  'The JSON must be exactly one Recipe object, never an array. If the text contains several recipes or parts, merge them ' +
  'into that one Recipe and keep each part as its own named section (a HowToSection in recipeInstructions, and a heading ' +
  'line such as "Crust:" in recipeIngredient).';
// For requests that send a JSON schema (OpenAI response_format json_schema, Anthropic output_config.format), as Home
// Assistant's AI Task does for structured data.
function schemaRule(schema) {
  return `The JSON must match this JSON schema exactly, with these property names: ${JSON.stringify(schema)}`;
}

// The schema a request asks the reply to follow, or null.
function requestSchema(body) {
  const rf = body.response_format;
  if (rf && rf.type === 'json_schema' && rf.json_schema && typeof rf.json_schema.schema === 'object') return rf.json_schema.schema;
  for (const f of [body.output_config && body.output_config.format, body.output_format]) {
    if (f && f.type === 'json_schema' && f.schema && typeof f.schema === 'object') return f.schema;
  }
  return null;
}

// Closes strings, objects and arrays left open (for example by a cut-off reply) and drops a dangling comma.
function repairJson(body) {
  let out = '';
  const stack = [];
  let inString = false;
  let escaped = false;
  for (const ch of body) {
    out += ch;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') stack.pop();
  }
  if (inString) out += '"';
  return out.replace(/,\s*$/, '') + stack.reverse().join('');
}

// Finds the JSON part of a reply: a ```json fence (closed or not), or the whole reply. When the request did not ask for
// JSON, a fence surrounded by a lot of prose is left alone because it is probably an ordinary answer with an example.
function extractJson(text, jsonRequested) {
  const fence = text.match(/```(?:json)?[ \t]*\r?\n([\s\S]*?)(?:\r?\n[ \t]*```|$)/i);
  if (fence && !jsonRequested && text.length - fence[0].length > 300) return null;
  const body = (fence ? fence[1] : text).trim();
  return /^[[{]/.test(body) ? { body, fenced: Boolean(fence) } : null;
}

// Apps that parse replies as JSON break on code fences, a cut-off reply or a one-item array wrapped around the object.
// Anything that cannot be read as JSON is returned untouched.
function tidyJson(text, jsonRequested) {
  const found = extractJson(text, jsonRequested);
  if (!found) return text;
  let parsed;
  let repaired = false;
  try {
    parsed = JSON.parse(found.body);
  } catch {
    try {
      parsed = JSON.parse(repairJson(found.body).replace(/,(\s*[}\]])/g, '$1'));
      repaired = true;
    } catch {
      return text;
    }
  }
  if (repaired) log('JSON reply was incomplete; closed the open brackets');
  if (Array.isArray(parsed) && parsed.length === 1 && parsed[0] && typeof parsed[0] === 'object' && !Array.isArray(parsed[0])) {
    return JSON.stringify(parsed[0]);
  }
  if (Array.isArray(parsed) && parsed.length > 1) {
    log(`JSON reply is a list of ${parsed.length} items; apps that expect a single object will reject it`);
  }
  if (repaired) return JSON.stringify(parsed);
  return found.fenced || found.body !== text.trim() ? found.body : text;
}

function logBlock(label, text) {
  const s = String(text).replace(/[A-Za-z0-9+/=]{1000,}/g, (m) => `(${m.length} base64 characters)`);
  const body = s.length > MAX_LOGGED_CHARS ? `${s.slice(0, MAX_LOGGED_CHARS)}\n... (${s.length - MAX_LOGGED_CHARS} more characters not shown)` : s;
  log(`${label}:\n${body}`);
}

// Logs one line per request (summary) or the whole exchange (full). Authorization headers are never logged.
function attachRequestLog(req, res) {
  if (LOG_MODE === 'off') return;
  const started = Date.now();
  const sent = [];
  if (LOG_MODE === 'full') {
    const write = res.write.bind(res);
    const end = res.end.bind(res);
    res.write = (chunk, ...rest) => {
      if (chunk) sent.push(Buffer.from(chunk));
      return write(chunk, ...rest);
    };
    res.end = (chunk, ...rest) => {
      if (chunk && typeof chunk !== 'function') sent.push(Buffer.from(chunk));
      return end(chunk, ...rest);
    };
  }
  res.on('finish', () => {
    const from = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    log(`${req.method} ${req.url} -> ${res.statusCode} in ${Date.now() - started}ms (from ${from}, request ${(req.rawBody || '').length} chars)`);
    if (LOG_MODE === 'full') {
      if (req.rawBody) logBlock('  request body', req.rawBody);
      logBlock('  response body', Buffer.concat(sent).toString('utf8'));
    }
  });
}

async function runClaude(opts) {
  let prompt = await withTranscripts(opts.prompt);
  // Tool requests and voice requests are never treated as JSON requests: their replies are read by the tool parser or spoken.
  const plain = !opts.voice && !opts.tools;
  const schema = plain && opts.schema ? opts.schema : null;
  const asksForJson = Boolean(schema) || (CLEAN_JSON && plain && JSON_REQUEST_RE.test(`${opts.system || ''}\n${opts.prompt}`));
  if (asksForJson) {
    const extra = schema ? schemaRule(schema) : RECIPE_REQUEST_RE.test(opts.prompt) ? RECIPE_RULE : '';
    prompt += `\n\n${JSON_RULE}${extra ? ` ${extra}` : ''}`;
  }
  if (opts.tools) prompt += `\n\n${TOOL_REMINDER}`;
  if (LOG_MODE === 'full') logBlock('  prompt sent to claude' + (opts.system ? ` (system: ${opts.system.length} chars)` : ''), prompt);
  // JSON replies are tidied as a whole, so they cannot be streamed live: the caller then gets the finished reply.
  const onDelta = asksForJson ? undefined : opts.onDelta;
  let out;
  if (schema) {
    // The CLI checks the reply against the schema itself. If that gives no result, the schema in the prompt still applies.
    try {
      out = await spawnClaude({ ...opts, prompt, onDelta, jsonSchema: schema });
    } catch (e) {
      if (e.name === 'AbortError' || e.status === 504) throw e;
      log(`structured output failed, retrying with the schema in the prompt only: ${e.message}`);
    }
    if (out && out.structured !== undefined) {
      out.result = JSON.stringify(out.structured);
      log('reply checked against the request\'s JSON schema');
    } else {
      if (out) log('the CLI returned no structured output; retrying with the schema in the prompt only');
      out = null;
    }
  }
  if (!out) out = await spawnClaude({ ...opts, prompt, onDelta });
  if (LOG_MODE === 'full') logBlock('  raw reply from claude', out.result);
  if (!out.streamed && !opts.voice && !opts.tools && CLEAN_JSON && typeof out.result === 'string') {
    const tidy = tidyJson(out.result, asksForJson);
    if (tidy !== out.result) {
      log('JSON reply tidied (removed code fence or unwrapped single-item array)');
      out.result = tidy;
    }
  }
  return out;
}

// Connectors (MCP servers) Claude may use. They come from the add-on options (remote servers with an address and an
// optional key) and from connectors.json in the add-on config folder, in the CLI's own {"mcpServers": {...}} format,
// which also allows local servers. connectors.json is read on every request, so its changes apply without a restart;
// an option with the same name as a server in the file wins. Other MCP configuration is always ignored, and every
// tool of a listed server is allowed without asking.
const CONNECTOR_NAME_RE = /^[\w-]+$/;
const connectorsFromOptions = (() => {
  const servers = {};
  let list = [];
  try {
    list = JSON.parse(process.env.CONNECTORS_OPTION || '[]');
  } catch {
    log('could not read the connectors option');
  }
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || !CONNECTOR_NAME_RE.test(c.name || '') || !/^https?:\/\//i.test(c.url || '')) {
      log(`connector option "${(c && c.name) || ''}" skipped: it needs a name (letters, digits, _ and -) and an http(s) address`);
      continue;
    }
    const server = { type: c.transport === 'sse' ? 'sse' : 'http', url: c.url };
    if (c.token) {
      const header = (c.header || '').trim();
      server.headers = header ? { [header]: c.token } : { Authorization: `Bearer ${c.token}` };
    }
    servers[c.name] = server;
  }
  return servers;
})();
// The CLI is given one merged file, written to a private temporary file because it can hold keys.
const CONNECTORS_MERGED = join(os.tmpdir(), 'claude_api_connectors.json');
let connectorsSeen = null;

function connectorsFromFile() {
  let text = '';
  try {
    text = fs.readFileSync(CONNECTORS_FILE, 'utf8');
  } catch {
    return { servers: {}, text };
  }
  if (!text.trim()) return { servers: {}, text };
  try {
    const servers = JSON.parse(text).mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('it has no "mcpServers" object');
    const bad = Object.keys(servers).filter((n) => !CONNECTOR_NAME_RE.test(n));
    if (bad.length) throw new Error(`server names may only use letters, digits, _ and -: ${bad.join(', ')}`);
    return { servers, text };
  } catch (e) {
    return { servers: {}, text, problem: e.message };
  }
}

function connectorArgs() {
  const file = connectorsFromFile();
  const servers = { ...file.servers, ...connectorsFromOptions };
  const names = Object.keys(servers);
  const merged = JSON.stringify({ mcpServers: servers });
  if (merged + file.text !== connectorsSeen) {
    connectorsSeen = merged + file.text;
    if (file.problem) log(`connectors.json is not used: ${file.problem}`);
    if (names.length) {
      fs.writeFileSync(CONNECTORS_MERGED, merged, { mode: 0o600 });
      log(`connectors: ${names.join(', ')}`);
    }
  }
  if (!names.length) return ['--strict-mcp-config'];
  return ['--mcp-config', CONNECTORS_MERGED, '--strict-mcp-config', '--allowedTools', names.map((n) => `mcp__${n}`).join(',')];
}

// With onDelta, the CLI runs in stream-json mode and onDelta(text) is called for every piece of text as it is generated.
// The promise still resolves with the complete reply. `signal` kills the process, e.g. when the client disconnects.
function spawnClaude({ prompt, media = [], system, model, sessionId, onDelta, signal, voice, jsonSchema }) {
  return new Promise((resolve, reject) => {
    // Built-in tools are disabled: this endpoint is not an agent with shell or file access. Connectors, if set up, are
    // the only tools the CLI itself can use.
    // Images and PDFs can only be given to the CLI as a stream-json message, which also requires stream-json output.
    const events = Boolean(onDelta) || media.length > 0;
    const args = ['-p', '--output-format', events ? 'stream-json' : 'json', '--tools', ''];
    if (events) args.push('--verbose');
    if (onDelta) args.push('--include-partial-messages');
    if (media.length) args.push('--input-format', 'stream-json');
    // Otherwise the CLI keeps copies of the pictures on disk. Voice conversations need their session to continue later.
    if (media.length && !voice) args.push('--no-session-persistence');
    // Without this, the CLI also spends a second request on naming the conversation.
    const env = media.length ? { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } : process.env;
    const useModel = model || DEFAULT_MODEL;
    if (useModel) args.push('--model', useModel);
    if (system) args.push(voice ? '--system-prompt' : '--append-system-prompt', system);
    if (sessionId) args.push('--resume', sessionId);
    if (jsonSchema) args.push('--json-schema', JSON.stringify(jsonSchema));
    args.push(...connectorArgs());

    const child = spawn('claude', args, { stdio: ['pipe', 'pipe', 'pipe'], cwd: '/tmp', env, signal });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    let out = '';
    let err = '';
    let pending = '';
    let final = null;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(Object.assign(new Error('claude timed out'), { status: 504 }));
    }, TIMEOUT_MS);

    const readLine = (line) => {
      if (!line.trim()) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      const delta = ev.event && ev.event.delta;
      if (ev.type === 'stream_event' && ev.event.type === 'content_block_delta' && delta && delta.type === 'text_delta') {
        try {
          onDelta(delta.text);
        } catch {
          // the client went away; the abort signal ends the process
        }
      } else if (ev.type === 'result') {
        final = ev;
      }
    };

    child.stdout.on('data', (d) => {
      if (!events) {
        out += d;
        return;
      }
      pending += d;
      let nl;
      while ((nl = pending.indexOf('\n')) >= 0) {
        readLine(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed;
      if (events) {
        readLine(pending);
        parsed = final;
      } else {
        try {
          parsed = JSON.parse(out);
        } catch {
          parsed = null;
        }
      }
      if (!parsed) {
        return reject(Object.assign(new Error(`claude exited ${code}: ${(err || out).slice(0, 500)}`), { status: 502 }));
      }
      if (parsed.is_error) {
        return reject(Object.assign(new Error(String(parsed.result || 'claude error').slice(0, 500)), { status: 502 }));
      }
      resolve({ result: parsed.result, structured: parsed.structured_output, session_id: parsed.session_id, usage: parsed.usage, cost_usd: parsed.total_cost_usd, streamed: Boolean(onDelta) });
    });

    // If the CLI exits before reading everything, the 'close' handler reports why.
    child.stdin.on('error', () => {});
    if (media.length) {
      const content = [...media, ...(prompt.trim() ? [{ type: 'text', text: prompt }] : [])];
      child.stdin.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
    } else {
      child.stdin.end(prompt);
    }
  });
}

function schedule(job) {
  return new Promise((resolve, reject) => {
    const start = () => {
      running++;
      job().then(resolve, reject).finally(() => {
        running--;
        const next = queue.shift();
        if (next) next();
      });
    };
    if (running < MAX_CONCURRENT) start();
    else queue.push(start);
  });
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === 'string' ? p : p && p.type === 'text' ? p.text : '')).join('\n');
  }
  return '';
}

// Images and PDFs in a message, as the content blocks Claude expects. Accepts OpenAI parts (image_url and file, holding a
// data: URL) and Anthropic blocks (image and document with a base64 source).
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
function contentMedia(content) {
  if (!Array.isArray(content)) return [];
  const refuse = (msg) => {
    throw Object.assign(new Error(msg), { status: 400 });
  };
  const blocks = [];
  for (const p of content) {
    if (!p) continue;
    let type;
    let data;
    if (p.type === 'image_url' || p.type === 'file') {
      const url = p.type === 'file' ? p.file && p.file.file_data : p.image_url && (p.image_url.url || p.image_url);
      const m = /^data:([^;,]+)[^,]*;base64,/i.exec(typeof url === 'string' ? url.slice(0, 200) : '');
      if (!m) refuse('images and files must be sent inside the request, as a base64 data: URL');
      type = m[1];
      data = url.slice(m[0].length);
    } else if (p.type === 'image' || (p.type === 'document' && p.source && p.source.type !== 'text')) {
      if (!p.source || p.source.type !== 'base64') refuse('images and documents must be sent inside the request, as base64');
      type = p.source.media_type;
      data = p.source.data;
    } else {
      continue;
    }
    type = String(type).toLowerCase().replace('image/jpg', 'image/jpeg');
    if (type !== 'application/pdf' && !IMAGE_TYPES.includes(type)) {
      refuse(`unsupported file type ${type}: use JPEG, PNG, GIF, WebP or PDF`);
    }
    blocks.push({ type: type === 'application/pdf' ? 'document' : 'image', source: { type: 'base64', media_type: type, data } });
  }
  return blocks;
}

function turnMedia(turns) {
  return turns.flatMap((t) => t.media || []);
}

// OpenAI clients send arbitrary model names; only pass through ones the CLI understands.
function cliModel(name) {
  return typeof name === 'string' && /^(claude|sonnet|opus|haiku|fable)/i.test(name) ? name : '';
}

// A single user turn is sent as-is; longer histories are flattened into a transcript.
function flattenTurns(turns) {
  if (turns.length === 1 && turns[0].role === 'User') return turns[0].text;
  return turns.map((t) => `${t.role}: ${t.text}`).join('\n\n') + '\n\nAssistant:';
}

// Tool calling. The CLI cannot be given a client's tools, so they are described in the system prompt and Claude asks
// for a call by writing <tool_call>{"name": ..., "arguments": {...}}</tool_call>. That text is turned into the client's
// own tool-call format, and the results the client sends back are shown to Claude as <tool_result> blocks.
const TOOL_OPEN = '<tool_call>';
const TOOL_CALL_RE = /<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/g;
const TOOL_REMINDER =
  '[Tools] If this needs a tool, reply only with <tool_call> blocks as described in your instructions. ' +
  'Otherwise answer normally.';

// Accepts OpenAI ({type: "function", function: {...}}) and Anthropic ({name, input_schema}) tool definitions.
function normalizeTools(list, choice) {
  if (!Array.isArray(list) || list.length === 0) return null;
  if (choice === 'none' || (choice && choice.type === 'none')) return null;
  const tools = list
    .map((t) => {
      if (t && t.type === 'function' && t.function) {
        return { name: t.function.name, description: t.function.description || '', parameters: t.function.parameters || {} };
      }
      if (t && t.name && t.input_schema) return { name: t.name, description: t.description || '', parameters: t.input_schema };
      return null;
    })
    .filter((t) => t && typeof t.name === 'string' && t.name);
  return tools.length ? tools : null;
}

// The tool the client insists on, if any: OpenAI "required" / {function: {name}}, Anthropic {type: "any"} / {type: "tool"}.
function forcedTool(choice) {
  if (choice === 'required' || (choice && choice.type === 'any')) return '*';
  if (choice && choice.type === 'function' && choice.function) return choice.function.name;
  if (choice && choice.type === 'tool') return choice.name;
  return null;
}

function toolPrompt(tools, choice) {
  const list = tools
    .map((t) => `- ${t.name}: ${t.description || '(no description)'}\n  arguments (JSON schema): ${JSON.stringify(t.parameters)}`)
    .join('\n');
  const forced = forcedTool(choice);
  return [
    '# Tools',
    'You can take actions and look things up with these tools:',
    list,
    'To use a tool, reply with one block per call, for example:',
    '<tool_call>{"name": "ToolName", "arguments": {"argument": "value"}}</tool_call>',
    'Write nothing else in that reply: the blocks are run by the system and are never shown or read aloud. Use only the ' +
      'tools listed above, with arguments that match their schema. The results come back to you in <tool_result> ' +
      'blocks; then answer the user, or call more tools if needed. Never say an action was done before you have seen ' +
      'its result. When no tool is needed, answer normally without any <tool_call> block.',
    forced === '*' ? 'For this request you must call at least one tool.' : forced ? `For this request you must call the ${forced} tool.` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function toolCallText(name, args) {
  return `${TOOL_OPEN}${JSON.stringify({ name, arguments: args || {} })}</tool_call>`;
}

function toolResultText(name, text, isError) {
  return `<tool_result name="${name}"${isError ? ' error="true"' : ''}>${text}</tool_result>`;
}

function parseArgs(value) {
  let args = value;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = {};
    }
  }
  return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
}

// Splits a reply into the text before the first <tool_call> and the calls themselves. Calls to unknown tools, or whose
// JSON cannot be read even after repair, are dropped and logged.
function splitToolCalls(text, tools) {
  const at = text.indexOf(TOOL_OPEN);
  if (at < 0) return { text, calls: [] };
  const names = new Map(tools.map((t) => [t.name.toLowerCase(), t.name]));
  const calls = [];
  for (const m of text.slice(at).matchAll(TOOL_CALL_RE)) {
    const raw = m[1].replace(/^```(?:json)?\s*|\s*```$/g, '');
    let call;
    try {
      call = JSON.parse(raw);
    } catch {
      try {
        call = JSON.parse(repairJson(raw));
      } catch {
        log(`ignored a tool call that is not valid JSON: ${raw.slice(0, 200)}`);
        continue;
      }
    }
    const name = call && names.get(String(call.name || '').toLowerCase());
    if (!name) {
      log(`ignored a call to unknown tool ${call && call.name}`);
      continue;
    }
    calls.push({ name, arguments: parseArgs(call.arguments ?? call.input ?? call.parameters) });
  }
  const before = text.slice(0, at).trim();
  if (calls.length === 0) {
    log('the reply asked for tools, but none of the calls could be used');
    return { text: before || "Sorry, I couldn't do that.", calls: [] };
  }
  return { text: before, calls };
}

// Passes streamed text on to `write`. With tools, it stops at the first <tool_call> (and holds back anything that may
// be the start of one), so call blocks are never sent as text. rest(final) is whatever of the final text was not sent.
function textStream(filterTools, write) {
  let held = '';
  let sent = '';
  let stopped = false;
  return {
    onDelta(text) {
      if (stopped) return;
      let emit = text;
      if (filterTools) {
        held += text;
        const at = held.indexOf(TOOL_OPEN);
        if (at >= 0) {
          emit = held.slice(0, at);
          stopped = true;
          held = '';
        } else {
          let keep = Math.min(TOOL_OPEN.length - 1, held.length);
          while (keep > 0 && !TOOL_OPEN.startsWith(held.slice(-keep))) keep--;
          emit = held.slice(0, held.length - keep);
          held = held.slice(held.length - keep);
        }
      }
      if (emit) {
        sent += emit;
        write(emit);
      }
    },
    rest(final) {
      return final.startsWith(sent) ? final.slice(sent.length) : '';
    },
  };
}

const voiceSessions = new Map();

function activeVoiceSession(key) {
  const session = voiceSessions.get(key);
  if (session && Date.now() - session.at <= VOICE_MEMORY_MS) return session.id;
  voiceSessions.delete(key);
  return null;
}

// Plain requests send the whole history they were given. Voice requests continue the stored CLI session while it is
// fresh, sending only what came after Claude's last turn (the new question, or the results of the tools it called), so
// the conversation survives clients that forget or send no history.
async function converse({ turns, system, model, voiceKey, onDelta, signal, tools, toolChoice, schema }) {
  const fullSystem = (base) => [base, system, tools && toolPrompt(tools, toolChoice)].filter(Boolean).join('\n\n');
  const hasTools = Boolean(tools);
  if (!voiceKey) {
    return runClaude({ prompt: flattenTurns(turns), media: turnMedia(turns), system: fullSystem(), model, onDelta, signal, tools: hasTools, schema });
  }

  let spoke = false;
  const opts = {
    system: fullSystem(VOICE_RULES),
    model,
    signal,
    voice: true,
    tools: hasTools,
    onDelta: onDelta && ((text) => {
      spoke = true;
      onDelta(text);
    }),
  };
  const sessionId = activeVoiceSession(voiceKey);
  const newTurns = turns.slice(turns.map((t) => t.role).lastIndexOf('Assistant') + 1);
  let out;
  if (sessionId && newTurns.length) {
    try {
      out = await runClaude({ ...opts, prompt: flattenTurns(newTurns), media: turnMedia(newTurns), sessionId });
    } catch (e) {
      if (spoke || e.name === 'AbortError') throw e;
      log(`could not continue voice session, starting a new one: ${e.message}`);
      voiceSessions.delete(voiceKey);
    }
  }
  if (!out) out = await runClaude({ ...opts, prompt: flattenTurns(turns), media: turnMedia(turns) });
  if (VOICE_MEMORY_MS > 0 && out.session_id) voiceSessions.set(voiceKey, { id: out.session_id, at: Date.now() });
  return out;
}

function startEventStream(req, res) {
  req.socket.setNoDelay(true);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
}

function openaiError(res, status, message) {
  send(res, status, { error: { message, type: 'invalid_request_error' } });
}

async function chatCompletions(req, res, body) {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return openaiError(res, 400, 'messages (array) is required');
  }
  const systems = [];
  const turns = [];
  const toolNames = new Map();
  for (const m of body.messages) {
    if (m.role === 'system' || m.role === 'developer') {
      systems.push(contentText(m.content));
    } else if (m.role === 'tool' || m.role === 'function') {
      const name = m.name || toolNames.get(m.tool_call_id) || 'tool';
      turns.push({ role: 'Tool', text: toolResultText(name, contentText(m.content)) });
    } else if (m.role === 'assistant') {
      const calls = (Array.isArray(m.tool_calls) ? m.tool_calls : []).map((c) => {
        const fn = c.function || {};
        toolNames.set(c.id, fn.name);
        return toolCallText(fn.name, parseArgs(fn.arguments));
      });
      turns.push({ role: 'Assistant', text: [contentText(m.content), ...calls].filter(Boolean).join('\n') });
    } else {
      turns.push({ role: 'User', text: contentText(m.content), media: contentMedia(m.content) });
    }
  }
  const schema = requestSchema(body);
  const wantsJson = body.response_format && body.response_format.type !== 'text';
  if (wantsJson && !schema) systems.push('Respond with only valid JSON, no markdown fences and no commentary.');
  const tools = normalizeTools(body.tools, body.tool_choice);

  const id = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const model = body.model || 'claude';
  const chunk = (delta, finish) =>
    `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

  // Streaming: the response starts when the first text arrives (or when a buffered JSON reply is ready).
  const abort = new AbortController();
  let begun = false;
  const begin = () => {
    if (begun) return;
    begun = true;
    startEventStream(req, res);
    res.write(chunk({ role: 'assistant', content: '' }, null));
  };
  if (body.stream) res.on('close', () => !res.writableFinished && abort.abort());
  const stream = textStream(Boolean(tools), (text) => {
    begin();
    res.write(chunk({ content: text }, null));
  });

  const out = await schedule(() =>
    converse({
      turns,
      system: systems.join('\n\n'),
      model: cliModel(body.model),
      voiceKey: req.voice ? String(body.user || 'default') : null,
      signal: abort.signal,
      tools,
      toolChoice: body.tool_choice,
      schema: requestSchema(body),
      onDelta: body.stream ? stream.onDelta : undefined,
    })
  );

  const { text, calls } = tools ? splitToolCalls(out.result, tools) : { text: out.result, calls: [] };
  const toolCalls = calls.map((c) => ({
    id: `call_${crypto.randomBytes(12).toString('hex')}`,
    type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.arguments) },
  }));
  if (toolCalls.length) log(`tool calls: ${calls.map((c) => `${c.name} ${JSON.stringify(c.arguments)}`).join(', ')}`);
  const finish = toolCalls.length ? 'tool_calls' : 'stop';

  const usage = {
    prompt_tokens: (out.usage && out.usage.input_tokens) || 0,
    completion_tokens: (out.usage && out.usage.output_tokens) || 0,
    total_tokens: ((out.usage && out.usage.input_tokens) || 0) + ((out.usage && out.usage.output_tokens) || 0),
  };

  if (body.stream) {
    begin();
    const rest = stream.rest(text);
    if (rest) res.write(chunk({ content: rest }, null));
    if (toolCalls.length) res.write(chunk({ tool_calls: toolCalls.map((c, index) => ({ index, ...c })) }, null));
    res.write(chunk({}, finish));
    if (body.stream_options && body.stream_options.include_usage) {
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
    return;
  }

  const message = { role: 'assistant', content: toolCalls.length && !text ? null : text };
  if (toolCalls.length) message.tool_calls = toolCalls;
  send(res, 200, { id, object: 'chat.completion', created, model, choices: [{ index: 0, message, finish_reason: finish }], usage });
}

function anthropicError(res, status, message) {
  send(res, status, { type: 'error', error: { type: status === 401 ? 'authentication_error' : 'invalid_request_error', message } });
}

// Anthropic Messages API, for clients (such as LiteLLM with a claude-* model) that use the native format.
async function anthropicMessages(req, res, body) {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return anthropicError(res, 400, 'messages (array) is required');
  }
  const toolNames = new Map();
  const turns = body.messages.map((m) => {
    const blocks = typeof m.content === 'string' ? [m.content] : Array.isArray(m.content) ? m.content : [];
    const parts = blocks.map((b) => {
      if (typeof b === 'string') return b;
      if (!b) return '';
      if (b.type === 'text') return b.text;
      if (b.type === 'tool_use') {
        toolNames.set(b.id, b.name);
        return toolCallText(b.name, b.input);
      }
      if (b.type === 'tool_result') return toolResultText(toolNames.get(b.tool_use_id) || 'tool', contentText(b.content), b.is_error);
      return '';
    });
    return { role: m.role === 'assistant' ? 'Assistant' : 'User', text: parts.filter(Boolean).join('\n'), media: contentMedia(m.content) };
  });
  const tools = normalizeTools(body.tools, body.tool_choice);

  const id = `msg_${crypto.randomBytes(12).toString('hex')}`;
  const model = body.model || 'claude';
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

  // Streaming: the response starts when the first text arrives (or when a buffered JSON reply is ready).
  const abort = new AbortController();
  let begun = false;
  let textOpen = false;
  const begin = () => {
    if (begun) return;
    begun = true;
    startEventStream(req, res);
    ev('message_start', {
      message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    });
  };
  const openText = () => {
    begin();
    if (textOpen) return;
    textOpen = true;
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  };
  if (body.stream) res.on('close', () => !res.writableFinished && abort.abort());
  const stream = textStream(Boolean(tools), (text) => {
    openText();
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
  });

  const out = await schedule(() =>
    converse({
      turns,
      system: contentText(body.system),
      model: cliModel(body.model),
      voiceKey: req.voice ? String((body.metadata && body.metadata.user_id) || 'default') : null,
      signal: abort.signal,
      tools,
      toolChoice: body.tool_choice,
      schema: requestSchema(body),
      onDelta: body.stream ? stream.onDelta : undefined,
    })
  );

  const { text, calls } = tools ? splitToolCalls(out.result, tools) : { text: out.result, calls: [] };
  const uses = calls.map((c) => ({ type: 'tool_use', id: `toolu_${crypto.randomBytes(12).toString('hex')}`, name: c.name, input: c.arguments }));
  if (uses.length) log(`tool calls: ${calls.map((c) => `${c.name} ${JSON.stringify(c.arguments)}`).join(', ')}`);
  const stopReason = uses.length ? 'tool_use' : 'end_turn';
  const inputTokens = (out.usage && out.usage.input_tokens) || 0;
  const outputTokens = (out.usage && out.usage.output_tokens) || 0;

  if (body.stream) {
    begin();
    const rest = stream.rest(text);
    if (rest) {
      openText();
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: rest } });
    }
    if (!uses.length) openText();
    if (textOpen) ev('content_block_stop', { index: 0 });
    uses.forEach((u, i) => {
      const index = i + (textOpen ? 1 : 0);
      ev('content_block_start', { index, content_block: { ...u, input: {} } });
      ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(u.input) } });
      ev('content_block_stop', { index });
    });
    ev('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { input_tokens: inputTokens, output_tokens: outputTokens } });
    ev('message_stop', {});
    res.end();
    return;
  }

  const content = [...(text || !uses.length ? [{ type: 'text', text }] : []), ...uses];
  send(res, 200, {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  });
}

const server = http.createServer(async (req, res) => {
  try {
    // Clients often glue base URL and path together badly (".../v1//v1/messages"), so normalize first.
    const cleanPath = req.url.split('?')[0].replace(/\/+/g, '/');
    req.voice = /^\/voice(\/|$)/.test(cleanPath);
    const path = cleanPath.replace(/^\/voice/, '').replace(/^(\/v1)+/, '/v1');

    if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true });
    attachRequestLog(req, res);
    if (!authorized(req)) {
      return path === '/v1/messages' ? anthropicError(res, 401, 'unauthorized') : send(res, 401, { error: 'unauthorized' });
    }

    if (req.method === 'POST' && path === '/v1/messages') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        return anthropicError(res, e.status || 400, e.status ? e.message : 'invalid JSON');
      }
      try {
        const started = Date.now();
        await anthropicMessages(req, res, body);
        log(`messages ok in ${Date.now() - started}ms`);
      } catch (e) {
        log(`error: ${e.message}`);
        if (!res.headersSent) anthropicError(res, e.status || 500, e.message);
        else if (!res.destroyed && !res.writableEnded) {
          res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: e.message } })}\n\n`);
          res.end();
        }
      }
      return;
    }

    if (req.method === 'GET' && path === '/v1/models') {
      return send(res, 200, { object: 'list', data: [{ id: 'claude', object: 'model', owned_by: 'anthropic' }] });
    }

    if (req.method === 'POST' && path === '/v1/chat/completions') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        return openaiError(res, e.status || 400, e.status ? e.message : 'invalid JSON');
      }
      try {
        const started = Date.now();
        await chatCompletions(req, res, body);
        log(`chat ok in ${Date.now() - started}ms`);
      } catch (e) {
        log(`error: ${e.message}`);
        if (!res.headersSent) openaiError(res, e.status || 500, e.message);
        else if (!res.destroyed && !res.writableEnded) {
          res.write(`data: ${JSON.stringify({ error: { message: e.message, type: 'api_error' } })}\n\n`);
          res.end('data: [DONE]\n\n');
        }
      }
      return;
    }

    if (req.method === 'POST' && path === '/v1/ask') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        return send(res, e.status || 400, { error: e.status ? e.message : 'invalid JSON' });
      }
      if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
        return send(res, 400, { error: 'prompt (string) is required' });
      }
      const started = Date.now();
      const out = await schedule(() =>
        runClaude({ prompt: body.prompt, system: body.system, model: body.model, sessionId: body.session_id })
      );
      log(`ask ok in ${Date.now() - started}ms`);
      return send(res, 200, out);
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    log(`error: ${e.message}`);
    send(res, e.status || 500, { error: e.message });
  }
});

server.listen(PORT, '0.0.0.0', () => log(`listening on :${PORT}`));
