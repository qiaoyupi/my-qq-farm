import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';

const MAX_LOGS = 200;
const LOG_RETENTION_DAYS = 7;
const LOG_DIR = path.resolve(process.cwd(), 'logs');
const logs = [];
let installed = false;
let lastPruneDateKey = '';

const rawConsole = {
  log: console.log.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
  brightGreen: '\x1b[92m',
  brightYellow: '\x1b[93m',
  brightBlue: '\x1b[94m',
  brightMagenta: '\x1b[95m',
  brightCyan: '\x1b[96m',
};

const TAG_ALIAS = {
  Action: '农田',
  HotReload: '热更新',
  RefCheck: '源站',
  Main: '系统',
  Notify: '通知',
  ALERT: '告警',
};

const TAG_COLORS = {
  农田: ANSI.brightGreen,
  牧场: ANSI.brightYellow,
  好友牧场: ANSI.yellow,
  好友: ANSI.brightCyan,
  仓库: ANSI.brightMagenta,
  商城: ANSI.brightMagenta,
  任务: ANSI.magenta,
  邮箱: ANSI.magenta,
  福利: ANSI.magenta,
  图鉴: ANSI.magenta,
  节气日历: ANSI.magenta,
  神秘商人: ANSI.magenta,
  稀有商店: ANSI.magenta,
  宠物: ANSI.brightBlue,
  旅行: ANSI.brightBlue,
  川蜀: ANSI.brightBlue,
  藏品: ANSI.brightBlue,
  琼酿: ANSI.cyan,
  夜间低频: ANSI.blue,
  调度: ANSI.gray,
  WS: ANSI.cyan,
  TSDK: ANSI.gray,
  ACE: ANSI.gray,
  热更新: ANSI.blue,
  源站: ANSI.gray,
  系统: ANSI.blue,
  通知: ANSI.blue,
  告警: ANSI.red,
};

const PREFIXED_RE = /^\[[^\]]+\]\s+\[(INFO|WARN|ERROR)\]\s/;
const LEADING_TAG_RE = /^\[([^\]]+)\]\s*(.*)$/;

function useColor() {
  if ('NO_COLOR' in process.env) return false;
  if (process.env.FORCE_COLOR === '0') return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0') return true;
  return Boolean(process.stdout && process.stdout.isTTY);
}

function formatDateKey(date = new Date()) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function formatTime(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function pruneOldLogs(todayKey) {
  if (lastPruneDateKey === todayKey) return;
  lastPruneDateKey = todayKey;
  try {
    if (!fs.existsSync(LOG_DIR)) return;
    const cutoffMs = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(LOG_DIR)) {
      if (!/^farm-\d{4}-\d{2}-\d{2}\.log$/.test(name)) continue;
      const fullPath = path.join(LOG_DIR, name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoffMs) fs.unlinkSync(fullPath);
      } catch {}
    }
  } catch {}
}

function appendLogFile(date, level, rawBody) {
  if (process.env.DISABLE_FILE_LOG === '1') return;
  try {
    const dateKey = formatDateKey(date);
    fs.mkdirSync(LOG_DIR, { recursive: true });
    pruneOldLogs(dateKey);
    const filePath = path.join(LOG_DIR, `farm-${dateKey}.log`);
    const ts = formatTime(date);
    const { tag, body } = parseTagAndBody(rawBody);
    const line = `[${dateKey} ${ts}] [${level}] [${tag}] ${body}\n`;
    fs.appendFileSync(filePath, line, 'utf8');
  } catch {}
}

export function getLogFilePath(date = new Date()) {
  return path.join(LOG_DIR, `farm-${formatDateKey(date)}.log`);
}

function displayWidth(str) {
  let w = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    w += cp > 0x2e7f ? 2 : 1;
  }
  return w;
}

function padDisplay(str, width) {
  const pad = Math.max(0, width - displayWidth(str));
  return str + ' '.repeat(pad);
}

function parseTagAndBody(text) {
  const m = text.match(LEADING_TAG_RE);
  if (!m) return { tag: '调度', body: text };
  const rawTag = m[1].trim();
  const tag = TAG_ALIAS[rawTag] || rawTag;
  return { tag, body: m[2] || '' };
}

function highlightBody(body, level, colorOn) {
  if (!colorOn) return body;
  if (level === 'ERROR') return `${ANSI.red}${body}${ANSI.reset}`;
  if (level === 'WARN') return `${ANSI.yellow}${body}${ANSI.reset}`;

  return body
    .replace(/(x\d+|\d+\s*(?:块地?|家|只|个|封|次|份|小时))/g, `${ANSI.bold}${ANSI.white}$1${ANSI.reset}`)
    .replace(/(下次唤醒:\s*[\d:]+(?:\s*（[^）]+）)?)/g, `${ANSI.dim}$1${ANSI.reset}`);
}

function formatConsoleLine(ts, level, rawBody) {
  const colorOn = useColor();
  const { tag, body } = parseTagAndBody(rawBody);
  const tagBox = padDisplay(`[${tag}]`, 10);

  if (!colorOn) {
    const lvl = level === 'ERROR' ? 'ERR ' : level === 'WARN' ? 'WARN' : 'INFO';
    return `${ts} ${lvl} ${tagBox} ${body}`;
  }

  const timeStr = `${ANSI.gray}${ts}${ANSI.reset}`;
  const lvlStr =
    level === 'ERROR'
      ? `${ANSI.bold}${ANSI.red}✖ ERR ${ANSI.reset}`
      : level === 'WARN'
        ? `${ANSI.bold}${ANSI.yellow}▲ WARN${ANSI.reset}`
        : `${ANSI.gray}· INFO${ANSI.reset}`;

  const tagColor = TAG_COLORS[tag] || ANSI.white;
  const tagStr = `${tagColor}${tagBox}${ANSI.reset}`;
  const bodyStr = highlightBody(body, level, true);

  return `${timeStr} ${lvlStr} ${tagStr} ${bodyStr}`;
}

function pushAndPrint(plainLine, consoleLine, level, date, rawBody) {
  logs.push(plainLine);
  if (logs.length > MAX_LOGS) logs.shift();
  appendLogFile(date, level, rawBody);
  if (level === 'ERROR') rawConsole.error(consoleLine);
  else if (level === 'WARN') rawConsole.warn(consoleLine);
  else rawConsole.log(consoleLine);
}

export function writeLog(msg, level = 'INFO') {
  const text = typeof msg === 'string' ? msg : util.format(msg);
  const now = new Date();
  const ts = formatTime(now);
  const lines = text.split(/\r?\n/);
  for (const part of lines) {
    if (!part.trim()) continue;
    const plain = PREFIXED_RE.test(part) ? part : `[${ts}] [${level}] ${part}`;
    const body = PREFIXED_RE.test(part) ? part.replace(PREFIXED_RE, '') : part;
    const styled = formatConsoleLine(ts, level, body);
    pushAndPrint(plain, styled, level, now, body);
  }
}

export function printBanner(info = {}) {
  const colorOn = useColor();
  const title = info.title || 'QQ 经典农场 · 轻量化自动挂机';
  const details = info.details || [];
  const width = Math.max(
    displayWidth(title) + 4,
    ...details.map((line) => displayWidth(line) + 4),
    48
  );
  const top = `╭${'─'.repeat(width)}╮`;
  const mid = `├${'─'.repeat(width)}┤`;
  const bot = `╰${'─'.repeat(width)}╯`;

  const row = (text, style = '') => {
    const inner = `  ${padDisplay(text, width - 2)}`;
    if (!colorOn) return `│${inner}│`;
    return `${ANSI.gray}│${ANSI.reset}${style}${inner}${ANSI.reset}${ANSI.gray}│${ANSI.reset}`;
  };

  const out = [
    colorOn ? `${ANSI.gray}${top}${ANSI.reset}` : top,
    row(title, `${ANSI.bold}${ANSI.brightGreen}`),
    ...(details.length ? [colorOn ? `${ANSI.gray}${mid}${ANSI.reset}` : mid] : []),
    ...details.map((line) => row(line, ANSI.white)),
    colorOn ? `${ANSI.gray}${bot}${ANSI.reset}` : bot,
  ].join('\n');

  rawConsole.log(out);
}

export function installLogger() {
  if (installed) return;
  installed = true;

  console.log = (...args) => writeLog(util.format(...args), 'INFO');
  console.warn = (...args) => writeLog(util.format(...args), 'WARN');
  console.error = (...args) => writeLog(util.format(...args), 'ERROR');
}

export function getLogs() {
  return logs.slice();
}
