import WebSocket from 'ws';
import protobuf from 'protobufjs';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../../config.js';
import { GatewayTokenProvider, TsdkRuntime } from './tsdk.js';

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
    this.userInfo = null;
    this.pending = new Map();
    this.hbTimer = null;
    this.heartbeatMisses = 0;
    this.serverTimeOffsetMs = 0;
    this.onKickout = null;
    this.onDogSkillGiftPending = null;
    this.onLandsChanged = null;
    this.onFarmSocialEventsChanged = null;
    this.onRanchFacilitiesChanged = null;
    this.onRanchMarketStockReady = null;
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

  async connect() {
    if (!this.code) throw new Error('auth: missing code');
    await this.loadProto();
    await this.ensureTsdk();

    this.seq = 1;
    this.serverSeq = 0;
    this.tokens.clear();

    const params = new URLSearchParams({
      os: CONFIG.os || 'Android',
      ver: CONFIG.clientVersion,
      code: this.code,
      platform: CONFIG.platform,
    });
    const url = `${CONFIG.serverUrl}?${params.toString()}`;

    await new Promise((resolve, reject) => {
      this.ws = new WebSocket(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13)',
          Origin: 'https://gate-obt.nqf.qq.com',
        },
      });

      this.ws.once('open', () => {
        console.log('[WS] 连接建立成功');
        resolve();
      });

      this.ws.on('message', (data) => this.handleMessage(data));

      this.ws.on('close', (code, reason) => {
        console.warn(`[WS] 连接关闭: ${code} ${reason.toString()}`);
        this.cleanup();
      });

      this.ws.once('error', (err) => {
        this.cleanup();
        reject(err);
      });
    });

    await this.loginAndEnterScene();
    this.startHeartbeat();
    this.startAceRuntime();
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
    });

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
      `[WS] PlayerLogin 成功: ${this.userInfo.name || '未知'} (GID=${this.gid}, Lv.${this.userInfo.level}, 金币=${this.userInfo.gold})`
    );

    if (this.openId) {
      this.tsdk.bindUser(this.openId);
      const initInfo = this.tsdk.getEncryptedInitInfo();
      if (initInfo) {
        this.tokens.stageInitToken(initInfo);
      }
    }

    const sceneReply = await this.switchScene(1);
    console.log(`[WS] PlayerSceneLogin 成功: 场景=${sceneReply?.global_scene_id || 1}`);
  }

  async switchScene(globalSceneId = 1) {
    const reply = await this.call('gamepb.globalscenepb.GlobalSceneService', 'PlayerSceneLogin', {
      global_scene_id: Number(globalSceneId) || 1,
    });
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
    this.hbTimer = setInterval(() => {
      if (!this.isConnected()) return;
      this.call('gamepb.userpb.UserService', 'Heartbeat', {
        gid: this.gid,
        client_version: CONFIG.clientVersion,
        field_3: 0,
      })
        .then((hbReply) => {
          this.heartbeatMisses = 0;
          if (hbReply?.server_time) {
            this.syncServerTime(hbReply.server_time);
          }
        })
        .catch((e) => {
          this.heartbeatMisses += 1;
          console.warn(`[WS] 心跳失败 (${this.heartbeatMisses}/3): ${e.message}`);
          if (this.heartbeatMisses >= 3) {
            console.warn('[WS] 连续 3 次心跳失败，判定为僵尸连接，主动关闭等待重连');
            this.close();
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

  async call(serviceName, methodName, payloadObj = {}, timeoutMs = 10000, typeOpts = {}) {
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
      await this.ensureTsdk();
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

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(currentSeq);
        reject(new Error(`RPC timeout: ${methodName}`));
      }, timeoutMs);

      this.pending.set(currentSeq, {
        resolve,
        reject,
        timer,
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
      await this.ensureTsdk();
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
          entry.resolve({ __decodeFailed: true });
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
      }
    } catch {
      // 忽略无关推送解析错误
    }
  }

  cleanup() {
    this.stopHeartbeat();
    this.stopAceRuntime();
    this.tokens.clear();
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('connection closed'));
    }
    this.pending.clear();
  }

  close() {
    this.cleanup();
    if (this.tsdk) {
      this.tsdk.destroy();
      this.tsdk = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }
}
