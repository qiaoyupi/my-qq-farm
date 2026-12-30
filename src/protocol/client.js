import WebSocket from 'ws';
import protobuf from 'protobufjs';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../../config.js';
import { GatewayTokenProvider, TsdkRuntime } from './tsdk.js';

// 对齐源站 request-priority.ts：后台业务请求最小发送间隔 200ms（<= 5 req/s），避免短请求突发触发网关限流/掉线；心跳、登录与 ACE 不受限
const BACKGROUND_PACING_MS = 200;

export class FarmClient {
  constructor(initialCode = '') {
    this.code = initialCode;
    this.ws = null;
    this.root = null;
    this.seq = 1;
    this.serverSeq = 0;
    this.gid = 0;
    this.openId = '';
    this.unlockedSceneIds = [1];
    this.currentSceneId = 1;
    this.userInfo = null;
    this.pending = new Map();
    this.hbTimer = null;
    this.stallTimer = null;
    this.stallLastWall = 0;
    this.stallLastMono = 0n;
    this.stallCount = 0;
    this.lastStallCause = '';
    this.heartbeatMisses = 0;
    this.connectedAt = 0;
    this.lastInboundAt = 0;
    this.lastHeartbeatAt = 0;
    this.wasOnline = false;
    this.intentionalClose = false;
    this.serverTimeOffsetMs = 0;
    this.businessTail = Promise.resolve();
    this.lastBusinessSentMono = 0;
    this.onKickout = null;
    this.onDisconnect = null;
    this.onDogSkillGiftPending = null;
    this.onLandsChanged = null;
    this.onFarmSocialEventsChanged = null;
    this.onRanchFacilitiesChanged = null;
    this.onRanchMarketStockReady = null;
    this.onIllustratedRewardRedDot = null;
    this.onRanchMarketVisitChanged = null;
    this.onFriendApplicationReceived = null;
    this.onGlobalSceneUnlocked = null;
    this.onTaskInfoNotify = null;
    this.aceTimers = [];
    this.aceAntiRunning = false;
    this.lastSpeedCheckAt = 0;
    this.tsdk = null;
    this.tokens = new GatewayTokenProvider();
  }

  syncServerTime(ts) {
    const n = Number(ts || 0);
    if (!Number.isFinite(n) || n <= 0) return;
    const ms = n < 1e12 ? n * 1000 : n;
    this.serverTimeOffsetMs = ms - Date.now();
  }

  getServerTimeMs() {
    return Date.now() + this.serverTimeOffsetMs;
  }

  getServerTimeSec() {
    return Math.floor(this.getServerTimeMs() / 1000);
  }

  serverTimeToLocalMs(serverMs) {
    const n = Number(serverMs || 0);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n - this.serverTimeOffsetMs;
  }

  setCode(newCode) {
    this.code = newCode;
  }

  isConnected() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  async loadProto() {
    if (this.root) return this.root;
    const protoDir = path.resolve(process.cwd(), 'proto');
    if (!fs.existsSync(protoDir)) {
      throw new Error('proto/ 目录不存在');
    }

    const protoFiles = fs
      .readdirSync(protoDir)
      .filter((f) => f.endsWith('.proto'))
      .map((f) => path.join(protoDir, f));

    if (protoFiles.length === 0) {
      throw new Error('proto/ 目录下未找到 .proto 文件');
    }

    const root = new protobuf.Root();
    root.resolvePath = (_origin, target) => {
      if (path.isAbsolute(target)) return target;
      return path.join(protoDir, target);
    };
    await root.load(protoFiles, { keepCase: true });
    this.root = root;
    return this.root;
  }

  async ensureTsdk() {
    if (!this.tsdk || this.tsdk.destroyed) {
      this.tsdk = new TsdkRuntime();
    }
    await this.tsdk.init();
    return this.tsdk;
  }

  getOldestPendingAgeMs() {
    const now = Date.now();
    let oldest = 0;
    for (const entry of this.pending.values()) {
      const age = Math.max(0, now - (entry.startedAt || now));
      if (age > oldest) oldest = age;
    }
    return oldest;
  }

  isGatewayHealthy() {
    return this.heartbeatMisses === 0 && this.getOldestPendingAgeMs() < 5000;
  }

  startStallProbe() {
    this.stopStallProbe();
    this.stallLastWall = Date.now();
    this.stallLastMono = process.hrtime.bigint();
    this.stallCount = 0;
    this.lastStallCause = '';
    this.stallTimer = setInterval(() => {
      const wall = Date.now();
      const mono = process.hrtime.bigint();
      const wallDelta = wall - this.stallLastWall;
      const monoDelta = Number((mono - this.stallLastMono) / 1000000n);
      this.stallLastWall = wall;
      this.stallLastMono = mono;
      const skew = wallDelta - monoDelta;
      if (skew > 2000) {
        this.stallCount += 1;
        this.lastStallCause = `主机挂起或时钟跳变(+${(skew / 1000).toFixed(1)}s)`;
        console.warn(`[WS] 停顿探针: ${this.lastStallCause}`);
      } else if (wallDelta > 65000) {
        this.stallCount += 1;
        this.lastStallCause = `事件循环或进程停顿(${(wallDelta / 1000).toFixed(1)}s)`;
        console.warn(`[WS] 停顿探针: ${this.lastStallCause}`);
      }
    }, 60000);
  }

  stopStallProbe() {
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
  }

  getCloseDiagnostics(socket) {
    const now = Date.now();
    const ageSec = this.connectedAt ? Math.round((now - this.connectedAt) / 1000) : 0;
    const inboundSec = this.lastInboundAt ? Math.round((now - this.lastInboundAt) / 1000) : 0;
    const hbSec = this.lastHeartbeatAt ? Math.round((now - this.lastHeartbeatAt) / 1000) : 0;
    const raw = socket?._socket;
    const tcp = raw
      ? `tcp[read=${Number(raw.bytesRead) || 0},write=${Number(raw.bytesWritten) || 0}]`
      : 'tcp=n/a';
    const stall = this.stallCount > 0 ? `, stall=${this.stallCount}(${this.lastStallCause})` : '';
    return `online=${ageSec}s, inbound=${inboundSec}s, hb=${hbSec}s, pending=${this.pending.size}, ${tcp}${stall}`;
  }

  async connect() {
    if (!this.code) throw new Error('auth: missing code');
    await this.loadProto();
    await this.ensureTsdk();

    this.seq = 1;
    this.serverSeq = 0;
    this.wasOnline = false;
    this.intentionalClose = false;
    this.connectedAt = 0;
    this.lastInboundAt = 0;
    this.lastHeartbeatAt = 0;
    this.heartbeatMisses = 0;
    this.tokens.clear();

    const params = new URLSearchParams({
      platform: CONFIG.platform,
      os: CONFIG.os || 'Windows',
      ver: CONFIG.clientVersion,
      code: this.code,
    });
    const url = `${CONFIG.serverUrl}?${params.toString()}`;

    await new Promise((resolve, reject) => {
      let settled = false;
      const socket = new WebSocket(url, {
        handshakeTimeout: 20000,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13)',
          Origin: 'https://gate-obt.nqf.qq.com',
        },
      });
      socket.binaryType = 'arraybuffer';
      this.ws = socket;

      socket.once('open', () => {
        if (this.ws !== socket) return;
        try {
          socket._socket?.setKeepAlive?.(true, 15000);
        } catch {}
        const now = Date.now();
        this.connectedAt = now;
        this.lastInboundAt = now;
        this.lastHeartbeatAt = now;
        settled = true;
        resolve();
      });

      socket.on('message', (data) => {
        if (this.ws !== socket) return;
        this.handleMessage(data);
      });

      socket.on('close', (code, reason) => {
        if (this.ws !== socket) return;
        const reasonStr = Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason || '');
        const wasOnline = this.wasOnline;
        const intentional = this.intentionalClose;
        const diag = this.getCloseDiagnostics(socket);
        console.warn(`[WS] 连接关闭: ${code}${reasonStr ? ` ${reasonStr}` : ''} (${diag})`);
        this.ws = null;
        this.wasOnline = false;
        this.cleanup();
        if (!intentional && settled && typeof this.onDisconnect === 'function') {
          this.onDisconnect({ source: 'ws_close', code: Number(code) || 0, reason: reasonStr, wasOnline, diagnostics: diag });
        }
      });

      socket.on('error', (err) => {
        if (this.ws !== socket) return;
        const msg = err?.message || String(err);
        if (!settled) {
          settled = true;
          this.ws = null;
          this.cleanup();
          reject(err);
        } else {
          console.warn(`[WS] 底层错误: ${msg}`);
        }
      });
    });

    await this.loginAndEnterScene();
  }

  async fetchUserSettings() {
    try {
      await this.call('gamepb.userpb.UserService', 'GetUserSettings', {}, 15000);
    } catch {
      // 忽略获取用户设置失败
    }
  }

  async loginAndEnterScene() {
    const reply = await this.call('gamepb.userpb.UserService', 'PlayerLogin', {
      sharer_id: 0,
      sharer_open_id: '',
      device_info: {
        client_version: CONFIG.clientVersion,
        sys_software: 'Windows',
      },
      share_cfg_id: 0,
      scene_id: '1234567',
      report_data: {
        minigame_channel: 'other-qq',
        minigame_platid: 2,
      },
      share_key: '',
      game_scene_id: 1,
    }, 20000);

    const basic = reply?.basic || {};
    this.gid = Number(basic.gid || 0);
    this.openId = String(basic.open_id || '').trim();
    this.unlockedSceneIds = Array.isArray(reply?.unlocked_scene_ids)
      ? reply.unlocked_scene_ids.map(Number)
      : [1];
    this.userInfo = {
      gid: this.gid,
      name: basic.name || '',
      level: Number(basic.level || 0),
      gold: Number(basic.gold || 0),
      exp: Number(basic.exp || 0),
      coupon: 0,
      goldBean: 0,
    };
    if (reply?.time_now_millis) {
      this.syncServerTime(reply.time_now_millis);
    }

    console.log(
      `[Main] 登录成功: ${this.userInfo.name || '未知'} (Lv.${this.userInfo.level}, 金币=${this.userInfo.gold})`
    );

    if (this.openId) {
      this.tsdk.bindUser(this.openId);
      const initInfo = this.tsdk.getEncryptedInitInfo();
      if (initInfo) {
        this.tokens.stageInitToken(initInfo);
      }
    }

    // 对齐源站 network.ts：PlayerLogin 成功后立即启动 ACE、心跳与停顿探针，再同步用户设置并进入场景 1
    this.wasOnline = true;
    this.startStallProbe();
    this.startAceRuntime();
    this.startHeartbeat();
    await this.fetchUserSettings();
    await this.switchScene(1);
  }

  async switchScene(globalSceneId = 1) {
    const sceneId = Number(globalSceneId) || 1;
    const reply = await this.call('gamepb.globalscenepb.GlobalSceneService', 'PlayerSceneLogin', {
      global_scene_id: sceneId,
    }, 20000);
    this.currentSceneId = sceneId;
    if (reply?.server_time) {
      this.syncServerTime(reply.server_time);
    }
    return reply;
  }

  tryLookup(typeName) {
    try {
      return this.root.lookupType(typeName);
    } catch {
      return null;
    }
  }

  lookupMessageType(serviceName, methodName, suffix, explicitName = '') {
    if (explicitName) {
      const direct = this.tryLookup(explicitName);
      if (direct) return direct;
      throw new Error(`未在 proto 中找到显式类型: ${explicitName}`);
    }
    const pkg = serviceName.split('.').slice(0, -1).join('.');
    const suffixes = suffix === 'Reply' ? ['Reply', 'Response'] : [suffix];
    const candidates = [];
    for (const s of suffixes) {
      candidates.push(`${serviceName}.${methodName}${s}`, `${pkg}.${methodName}${s}`);
    }
    for (const name of candidates) {
      const found = this.tryLookup(name);
      if (found) return found;
    }
    throw new Error(`未在 proto 中找到类型: ${candidates.join(' 或 ')}`);
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatMisses = 0;
    this.lastHeartbeatAt = Date.now();
    this.hbTimer = setInterval(() => {
      if (!this.isConnected()) return;
      this.call('gamepb.userpb.UserService', 'Heartbeat', {
        gid: this.gid,
        client_version: CONFIG.clientVersion,
        field_3: 0,
      }, 20000)
        .then((hbReply) => {
          this.heartbeatMisses = 0;
          this.lastHeartbeatAt = Date.now();
          if (hbReply?.server_time) {
            this.syncServerTime(hbReply.server_time);
          }
        })
        .catch((e) => {
          if (!this.isConnected()) return;
          this.heartbeatMisses += 1;
          const inboundSilenceMs = Math.max(0, Date.now() - (this.lastInboundAt || 0));
          console.warn(
            `[WS] 心跳失败 (${this.heartbeatMisses}/5, inbound=${Math.round(inboundSilenceMs / 1000)}s): ${e.message}`
          );
          if (this.heartbeatMisses >= 5 && inboundSilenceMs > 30000) {
            const diag = this.getCloseDiagnostics(this.ws);
            console.warn(`[WS] 连续 5 次心跳失败且超过 30 秒无入站数据，判定为僵尸连接并断开 (${diag})`);
            const wasOnline = this.wasOnline;
            this.intentionalClose = true;
            this.wasOnline = false;
            this.cleanup();
            if (this.ws) {
              const socket = this.ws;
              this.ws = null;
              try {
                socket.terminate();
              } catch {
                try { socket.close(); } catch {}
              }
            }
            if (typeof this.onDisconnect === 'function') {
              this.onDisconnect({
                source: 'heartbeat_timeout',
                code: 0,
                reason: '连续 5 次心跳失败且超过 30 秒无入站数据',
                wasOnline,
                diagnostics: diag,
              });
            }
          }
        });
    }, CONFIG.heartbeatIntervalMs);
  }

  stopHeartbeat() {
    if (this.hbTimer) {
      clearInterval(this.hbTimer);
      this.hbTimer = null;
    }
  }

  startAceRuntime() {
    this.stopAceRuntime();
    this.lastSpeedCheckAt = Date.now();

    const sendAntiData = async () => {
      if (!this.isConnected() || !this.tsdk?.ready || this.aceAntiRunning) return;
      this.aceAntiRunning = true;
      try {
        const data = this.tsdk.getDataToServer();
        if (!data || data.length === 0) return;
        const reply = await this.call('gamepb.acepb.AceService', 'AntiData', { data }, 10000);
        if (reply?.result && reply.result.length > 0 && this.tsdk?.ready) {
          this.tsdk.sendDataFromServer(Buffer.from(reply.result));
        }
      } catch (e) {
        console.warn('[ACE] AntiData 异常:', e.message);
      } finally {
        this.aceAntiRunning = false;
      }
    };

    const safeRun = (fn) => {
      try {
        if (this.tsdk?.ready) fn();
      } catch (e) {
        console.warn('[ACE] 任务异常:', e.message);
      }
    };

    this.aceTimers.push(setInterval(sendAntiData, 5000));
    this.aceTimers.push(setInterval(() => safeRun(() => this.tsdk.processReceivedData()), 5000));
    this.aceTimers.push(setInterval(() => safeRun(() => this.tsdk.heartbeatTick()), 25000));
    this.aceTimers.push(
      setInterval(() => {
        const now = Date.now();
        const elapsed = now - this.lastSpeedCheckAt;
        this.lastSpeedCheckAt = now;
        safeRun(() => this.tsdk.detectSpeedHack(elapsed));
      }, 30000)
    );
    this.aceTimers.push(setInterval(() => safeRun(() => this.tsdk.sendStatus()), 150000));
  }

  stopAceRuntime() {
    for (const timer of this.aceTimers) clearInterval(timer);
    this.aceTimers = [];
    this.aceAntiRunning = false;
  }

  isCriticalMethod(serviceName, methodName) {
    return (
      methodName === 'Heartbeat' ||
      methodName === 'AntiData' ||
      methodName === 'PlayerLogin' ||
      methodName === 'PlayerSceneLogin' ||
      methodName === 'GetUserSettings' ||
      serviceName === 'gamepb.acepb.AceService'
    );
  }

  async call(serviceName, methodName, payloadObj = {}, timeoutMs = 10000, typeOpts = {}) {
    if (this.isCriticalMethod(serviceName, methodName)) {
      return this._sendCall(serviceName, methodName, payloadObj, timeoutMs, typeOpts);
    }
    // 对齐源站 request-priority.ts + network.ts：普通业务请求单通道串行且至少间隔 200ms，绝不与心跳/ACE 争抢或突发打满单条 WS
    const run = this.businessTail.then(async () => {
      if (this.lastBusinessSentMono > 0) {
        const waitMs = Math.ceil(this.lastBusinessSentMono + BACKGROUND_PACING_MS - performance.now());
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
      this.lastBusinessSentMono = performance.now();
      return this._sendCall(serviceName, methodName, payloadObj, timeoutMs, typeOpts);
    });
    this.businessTail = run.then(() => {}, () => {});
    return run;
  }

  async _sendCall(serviceName, methodName, payloadObj = {}, timeoutMs = 10000, typeOpts = {}) {
    if (!this.isConnected()) throw new Error('ws not connected');

    const GateMessage = this.root.lookupType('gatepb.Message');
    let bodyBytes;
    if (typeOpts.rawBody) {
      bodyBytes = Buffer.from(typeOpts.rawBody);
    } else {
      const ReqType = this.lookupMessageType(serviceName, methodName, 'Request', typeOpts.reqType || '');
      bodyBytes = Buffer.from(ReqType.encode(ReqType.create(payloadObj)).finish());
    }

    if (bodyBytes.length > 0) {
      if (!this.tsdk?.ready) await this.ensureTsdk();
      if (!this.isConnected()) throw new Error('ws not connected');
      bodyBytes = this.tsdk.encryptBuffer(bodyBytes);
    }

    const currentSeq = this.seq++;
    const packet = GateMessage.encode(
      GateMessage.create({
        meta: {
          service_name: serviceName,
          method_name: methodName,
          client_seq: currentSeq,
          server_seq: this.serverSeq,
          message_type: 1,
        },
        body: bodyBytes,
        token: this.tokens.next(),
      })
    ).finish();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(currentSeq);
        reject(new Error(`RPC timeout: ${methodName}`));
      }, timeoutMs);

      this.pending.set(currentSeq, {
        resolve,
        reject,
        timer,
        startedAt: Date.now(),
        serviceName,
        methodName,
        respType: typeOpts.respType || '',
        tolerantDecode: Boolean(typeOpts.tolerantDecode),
      });
      this.ws.send(packet);
    });
  }

  async sendNoReply(serviceName, methodName, payloadObj = {}, typeOpts = {}) {
    if (!this.isConnected()) throw new Error('ws not connected');

    const currentSeq = this.seq++;
    const GateMessage = this.root.lookupType('gatepb.Message');
    let bodyBytes;
    if (typeOpts.rawBody) {
      bodyBytes = Buffer.from(typeOpts.rawBody);
    } else {
      const ReqType = this.lookupMessageType(serviceName, methodName, 'Request', typeOpts.reqType || '');
      bodyBytes = Buffer.from(ReqType.encode(ReqType.create(payloadObj)).finish());
    }

    if (bodyBytes.length > 0) {
      if (!this.tsdk?.ready) await this.ensureTsdk();
      bodyBytes = this.tsdk.encryptBuffer(bodyBytes);
    }

    const packet = GateMessage.encode(
      GateMessage.create({
        meta: {
          service_name: serviceName,
          method_name: methodName,
          client_seq: currentSeq,
          server_seq: this.serverSeq,
          message_type: 1,
        },
        body: bodyBytes,
        token: this.tokens.next(),
      })
    ).finish();

    this.ws.send(packet);
  }

  handleMessage(rawData) {
    try {
      this.lastInboundAt = Date.now();
      const GateMessage = this.root.lookupType('gatepb.Message');
      const msg = GateMessage.decode(new Uint8Array(rawData));

      const sSeq = Number(msg.meta?.server_seq || 0);
      if (sSeq > this.serverSeq) {
        this.serverSeq = sSeq;
      }

      // message_type === 3: 服务器推送通知 (Notify)
      if (msg.meta?.message_type === 3) {
        this.handleNotify(msg);
        return;
      }

      const seq = Number(msg.meta?.client_seq || 0);
      const entry = this.pending.get(seq);
      if (!entry) return;

      clearTimeout(entry.timer);
      this.pending.delete(seq);

      const errCode = Number(msg.meta?.error_code || 0);
      if (errCode !== 0) {
        entry.reject(new Error(`RPC error ${errCode}: ${msg.meta?.error_message || ''}`));
        return;
      }

      const RespType = this.lookupMessageType(entry.serviceName, entry.methodName, 'Reply', entry.respType || '');
      try {
        const decoded = RespType.decode(msg.body);
        entry.resolve(decoded);
      } catch (decodeErr) {
        if (entry.tolerantDecode) {
          entry.resolve({
            __decodeFailed: true,
            __decodeError: decodeErr.message,
            __rawHex: msg.body ? Buffer.from(msg.body).toString('hex') : '',
          });
        } else {
          entry.reject(decodeErr);
        }
      }
    } catch (err) {
      console.error('[WS] 解包失败:', err.message);
    }
  }

  handleNotify(msg) {
    try {
      const EventMessage = this.tryLookup('gatepb.EventMessage');
      if (!EventMessage || !msg.body?.length) return;
      const ev = EventMessage.decode(msg.body);
      const type = ev.message_type || '';
      if (type.includes('Kickout')) {
        const Kickout = this.tryLookup('gatepb.KickoutNotify');
        const info = Kickout ? Kickout.decode(ev.body) : {};
        const reason = info.reason_message || type;
        console.warn(`[WS] 收到踢下线通知: ${reason}`);
        if (typeof this.onKickout === 'function') {
          this.onKickout(reason);
        }
      } else if (type.includes('ItemNotify')) {
        const ItemNotify = this.tryLookup('gamepb.itempb.ItemNotify');
        if (ItemNotify) {
          const n = ItemNotify.decode(ev.body);
          for (const itemChg of n.items || []) {
            const item = itemChg?.item;
            if (!item) continue;
            const id = Number(item.id || 0);
            const count = Number(item.count || 0);
            const delta = Number(itemChg.delta || 0);
            if (this.userInfo) {
              if (id === 1101) {
                if (count > 0) this.userInfo.exp = count;
                else if (delta !== 0) this.userInfo.exp = Math.max(0, Number(this.userInfo.exp || 0) + delta);
              } else if (id === 1 || id === 1001) {
                if (count > 0) this.userInfo.gold = count;
                else if (delta !== 0) this.userInfo.gold = Math.max(0, Number(this.userInfo.gold || 0) + delta);
              } else if (id === 1002) {
                if (count > 0) this.userInfo.coupon = count;
                else if (delta !== 0) this.userInfo.coupon = Math.max(0, Number(this.userInfo.coupon || 0) + delta);
              } else if (id === 1005) {
                if (count > 0) this.userInfo.goldBean = count;
                else if (delta !== 0) this.userInfo.goldBean = Math.max(0, Number(this.userInfo.goldBean || 0) + delta);
              }
            }
            if ((id === 7002 || id === 1008) && delta > 0 && typeof this.onRanchMarketStockReady === 'function') {
              this.onRanchMarketStockReady({ id, count, delta });
            }
          }
        }
      } else if (type.includes('BasicNotify')) {
        const BasicNotify = this.tryLookup('gamepb.userpb.BasicNotify');
        if (BasicNotify && this.userInfo) {
          const n = BasicNotify.decode(ev.body);
          if (n.basic) {
            if (Number(n.basic.level || 0) > 0) this.userInfo.level = Number(n.basic.level);
            if (Number(n.basic.gold || 0) >= 0) this.userInfo.gold = Number(n.basic.gold);
            if (Number(n.basic.exp || 0) >= 0) this.userInfo.exp = Number(n.basic.exp);
          }
        }
      } else if (type.includes('PendingGiftCountNotify')) {
        const PendingGiftCountNotify = this.tryLookup('gamepb.dogpb.PendingGiftCountNotify');
        if (PendingGiftCountNotify) {
          const n = PendingGiftCountNotify.decode(ev.body);
          const count = Math.max(0, Number(n.count || 0));
          if (count > 0 && typeof this.onDogSkillGiftPending === 'function') {
            this.onDogSkillGiftPending(count);
          }
        }
      } else if (type.includes('LandsNotify')) {
        const LandsNotify = this.tryLookup('gamepb.plantpb.LandsNotify');
        if (LandsNotify) {
          const n = LandsNotify.decode(ev.body);
          const hostGid = Number(n.host_gid || 0);
          const lands = n.lands || [];
          if (lands.length > 0 && (hostGid === this.gid || hostGid === 0) && typeof this.onLandsChanged === 'function') {
            this.onLandsChanged(lands, hostGid);
          }
        }
      } else if (type.includes('FarmSocialEventsNotify')) {
        const FarmSocialEventsNotify = this.tryLookup('gamepb.plantpb.FarmSocialEventsNotify');
        if (FarmSocialEventsNotify) {
          const n = FarmSocialEventsNotify.decode(ev.body);
          const hostGid = Number(n.host_gid || 0);
          const events = n.social_events || [];
          if ((hostGid === this.gid || hostGid === 0) && typeof this.onFarmSocialEventsChanged === 'function') {
            this.onFarmSocialEventsChanged(events);
          }
        }
      } else if (type === 'gamepb.homesteadpb.FacilitiesNotify' || type.includes('FacilitiesNotify')) {
        const FacilitiesNotify = this.tryLookup('gamepb.homesteadpb.FacilitiesNotify');
        if (FacilitiesNotify) {
          const n = FacilitiesNotify.decode(ev.body);
          const hostGid = Number(n.host_gid || 0);
          const facilities = n.facilities || [];
          if (hostGid > 0 && hostGid === this.gid && typeof this.onRanchFacilitiesChanged === 'function') {
            this.onRanchFacilitiesChanged(facilities);
          }
        }
      } else if (type.includes('IllustratedRewardRedDotNotifyV2')) {
        const Notify = this.tryLookup('gamepb.illustratedpb.IllustratedRewardRedDotNotifyV2');
        if (Notify) {
          const n = Notify.decode(ev.body);
          const payload = {
            normal: Boolean(n.normal_reward_available),
            premium: Boolean(n.premium_reward_available),
            ranch: Boolean(n.ranch_reward_available),
          };
          if ((payload.normal || payload.premium || payload.ranch) && typeof this.onIllustratedRewardRedDot === 'function') {
            this.onIllustratedRewardRedDot(payload);
          }
        }
      } else if (type.includes('RotationShopNotify')) {
        const Notify =
          this.tryLookup('gamepb.ranchpb.RotationShopNotify') ||
          this.tryLookup('gamepb.shoppb.RotationShopNotify');
        if (Notify) {
          const n = Notify.decode(ev.body);
          const ranchMarket = (n.shops || []).find((s) => Number(s?.shop_id || 0) === 7);
          if (ranchMarket && typeof this.onRanchMarketVisitChanged === 'function') {
            this.onRanchMarketVisitChanged({
              shopId: 7,
              present: Boolean(ranchMarket.present),
              periodDay: Number(ranchMarket.period_day || 0),
              roundIndex: Number(ranchMarket.round_index || 0),
            });
          }
        }
      } else if (type.includes('FriendApplicationReceivedNotify')) {
        const Notify = this.tryLookup('gamepb.friendpb.FriendApplicationReceivedNotify');
        if (Notify) {
          const n = Notify.decode(ev.body);
          const apps = n.applications || [];
          if (apps.length > 0 && typeof this.onFriendApplicationReceived === 'function') {
            this.onFriendApplicationReceived(apps);
          }
        }
      } else if (type.includes('GlobalSceneUnlockNotify')) {
        const Notify = this.tryLookup('gamepb.globalscenepb.GlobalSceneUnlockNotify');
        if (Notify) {
          const n = Notify.decode(ev.body);
          const incoming = (n.unlocked_scenes || []).map(Number).filter((id) => id > 0);
          if (incoming.length > 0) {
            const prev = new Set(Array.isArray(this.unlockedSceneIds) ? this.unlockedSceneIds : [1]);
            const newlyUnlocked = incoming.filter((id) => !prev.has(id));
            for (const id of incoming) prev.add(id);
            this.unlockedSceneIds = [...prev].sort((a, b) => a - b);
            if (newlyUnlocked.length > 0) {
              console.log(`[WS] 场景动态解锁: ${newlyUnlocked.join(', ')}`);
              if (typeof this.onGlobalSceneUnlocked === 'function') {
                this.onGlobalSceneUnlocked(newlyUnlocked);
              }
            }
          }
        }
      } else if (type.includes('TaskInfoNotify')) {
        const Notify = this.tryLookup('gamepb.taskpb.TaskInfoNotify');
        if (Notify) {
          const n = Notify.decode(ev.body);
          if (n.task_info && typeof this.onTaskInfoNotify === 'function') {
            this.onTaskInfoNotify(n.task_info, { globalSceneId: this.currentSceneId });
          }
        }
      }
    } catch {
      // 忽略无关推送解析错误
    }
  }

  cleanup() {
    this.stopHeartbeat();
    this.stopStallProbe();
    this.stopAceRuntime();
    this.businessTail = Promise.resolve();
    this.lastBusinessSentMono = 0;
    this.tokens.clear();
    if (this.tsdk) {
      this.tsdk.destroy();
      this.tsdk = null;
    }
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('connection closed'));
    }
    this.pending.clear();
  }

  close() {
    this.intentionalClose = true;
    this.wasOnline = false;
    this.cleanup();
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close();
      } catch {}
    }
  }
}
