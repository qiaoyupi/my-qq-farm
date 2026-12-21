import util from 'node:util';

const MAX_LOGS = 200;
const logs = [];
let installed = false;

const rawConsole = {
  log: console.log.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

const PREFIXED_RE = /^\[[^\]]+\]\s+\[(INFO|WARN|ERROR)\]\s/;

function pushAndPrint(line, level) {
  logs.push(line);
  if (logs.length > MAX_LOGS) logs.shift();
  if (level === 'ERROR') rawConsole.error(line);
  else if (level === 'WARN') rawConsole.warn(line);
  else rawConsole.log(line);
}

export function writeLog(msg, level = 'INFO') {
  const text = typeof msg === 'string' ? msg : util.format(msg);
  const ts = new Date().toLocaleTimeString();
  const lines = text.split(/\r?\n/);
  for (const part of lines) {
    if (!part.trim()) continue;
    const formatted = PREFIXED_RE.test(part) ? part : `[${ts}] [${level}] ${part}`;
    pushAndPrint(formatted, level);
  }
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
