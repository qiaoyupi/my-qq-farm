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
    let delay = Math.round(
      this.gaussianRandom() * this.cfg.actionStdDevMs + this.cfg.actionMeanMs
    );
    if (delay < this.cfg.actionMinMs) delay = this.cfg.actionMinMs;

    const elapsed = Date.now() - this.lastActionAt;
    if (elapsed < this.cfg.actionMinMs) {
      delay += this.cfg.actionMinMs - elapsed;
    }

    await new Promise((r) => setTimeout(r, delay));
    this.lastActionAt = Date.now();
  }

  getWakeupDelayMs() {
    const { wakeupMinDelaySec, wakeupMaxDelaySec } = this.cfg;
    const sec =
      wakeupMinDelaySec +
      Math.floor(Math.random() * (wakeupMaxDelaySec - wakeupMinDelaySec));
    return sec * 1000;
  }

  getSleepWindowRemainingMs(now = new Date()) {
    const h = now.getHours();
    const { sleepStartHour, sleepEndHour } = this.cfg;
    const inWindow =
      sleepStartHour < sleepEndHour
        ? h >= sleepStartHour && h < sleepEndHour
        : h >= sleepStartHour || h < sleepEndHour;

    if (!inWindow) return 0;

    const wake = new Date(now);
    wake.setHours(
      sleepEndHour,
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

  shouldTrip(err) {
    const msg = String(err?.message || err || '').toLowerCase();
    const isFatal =
      msg.includes('unexpected server response: 400') ||
      msg.includes('code') ||
      msg.includes('auth') ||
      msg.includes('limit') ||
      msg.includes('risk') ||
      msg.includes('kick');

    this.consecErrors += 1;
    if (isFatal || this.consecErrors >= this.cfg.maxConsecErrors) {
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
