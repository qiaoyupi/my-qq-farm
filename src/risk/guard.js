import { CONFIG } from '../../config.js';

export class RiskGuard {
  constructor(cfg = CONFIG.risk) {
    this.cfg = cfg;
    this.consecErrors = 0;
    this.lastActionAt = 0;
    this.circuitOpen = false;
  }

  gaussianRandom() {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  }

  async waitAction() {
    const minMs = Number(this.cfg.actionMinMs ?? 3000);
    const maxMs = Number(this.cfg.actionMaxMs ?? 5000);
    const span = Math.max(0, maxMs - minMs);
    const delay = minMs + Math.floor(Math.random() * (span + 1));

    await new Promise((r) => setTimeout(r, delay));
    this.lastActionAt = Date.now();
  }

  isNightWindow(now = new Date()) {
    const h = now.getHours();
    const { sleepStartHour, sleepEndHour } = this.cfg;
    if (sleepStartHour === sleepEndHour) return false;
    return sleepStartHour < sleepEndHour
      ? h >= sleepStartHour && h < sleepEndHour
      : h >= sleepStartHour || h < sleepEndHour;
  }

  getNightDelayMs() {
    const minSec = Number(this.cfg.nightDelayMinSec ?? 300);
    const maxSec = Number(this.cfg.nightDelayMaxSec ?? 600);
    const span = Math.max(0, maxSec - minSec);
    const sec = minSec + Math.floor(Math.random() * (span + 1));
    return sec * 1000;
  }

  getWakeupDelayMs(now = new Date()) {
    if (this.isNightWindow(now)) return this.getNightDelayMs();
    const { wakeupMinDelaySec, wakeupMaxDelaySec } = this.cfg;
    const sec =
      wakeupMinDelaySec +
      Math.floor(Math.random() * (wakeupMaxDelaySec - wakeupMinDelaySec));
    return sec * 1000;
  }

  getRiskyDelayMs(now = new Date()) {
    return this.isNightWindow(now) ? this.getNightDelayMs() : 0;
  }

  formatDelay(ms) {
    const totalSec = Math.max(1, Math.round(ms / 1000));
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    return min > 0 ? `${min} 分 ${sec} 秒` : `${sec} 秒`;
  }

  getSleepWindowRemainingMs(now = new Date()) {
    if (!this.cfg.enableNightSleep) return 0;
    if (!this.isNightWindow(now)) return 0;

    const wake = new Date(now);
    wake.setHours(
      this.cfg.sleepEndHour,
      Math.floor(Math.random() * 45),
      Math.floor(Math.random() * 60),
      0
    );
    if (wake <= now) wake.setDate(wake.getDate() + 1);
    return wake.getTime() - now.getTime();
  }

  recordSuccess() {
    this.consecErrors = 0;
  }

  shouldTrip(err, isConnected = false) {
    const msg = String(err?.message || err || '').toLowerCase();

    // 明确的鉴权/踢下线/握手失效错误 -> 直接熔断
    const isAuthFatal =
      msg.includes('unexpected server response: 400') ||
      msg.includes('auth:') ||
      msg.includes('kickout') ||
      msg.includes('踢下线') ||
      msg.includes('session expired') ||
      msg.includes('invalid code') ||
      msg.includes('token expired');
    if (isAuthFatal) {
      this.consecErrors += 1;
      this.circuitOpen = true;
      return true;
    }

    // 业务层 RPC 报错（例如 1000019 种子不足、道具不足、目标已变更等）绝不熔断、绝不断开长连接！
    if (msg.includes('rpc error')) {
      return false;
    }

    // 长连接仍然存活时，普通单次异常也不主动断开连接，避免浪费一次性 code
    if (isConnected) {
      return false;
    }

    // 仅在连接已断开且连续重连失败达到上限时才熔断
    this.consecErrors += 1;
    if (this.consecErrors >= this.cfg.maxConsecErrors) {
      this.circuitOpen = true;
      return true;
    }
    return false;
  }

  getBackoffMs() {
    return Math.min(600_000, 10_000 * Math.pow(2, this.consecErrors));
  }

  resetCircuit() {
    this.consecErrors = 0;
    this.circuitOpen = false;
  }
}
