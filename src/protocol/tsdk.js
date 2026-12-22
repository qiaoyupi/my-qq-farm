import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const TSDK_VERSION = 'v3.9.0.1797539261';
const TSDK_SHA256 = '788149d355a1e16252cc38e6f1cbad2af1a8b2ea56aa43288348d2138e66a60a';
const QQ_APP_ID = '1112386029';
const TSDK_GAME_ID = 3167;
const TSDK_APP_KEY = '0';
const QQ_USER_DATA_PATH = 'qqfile://usr/';
const QQ_DEVICE_TEXT = 'windows;windows;windows 10.0;0;';

const RUNTIME_TABLE = Buffer.from([
  93, 86, 110, 34, 65, 129, 8, 113, 53, 192, 121, 32, 86, 162, 255, 139,
  217, 70, 223, 0, 45, 176, 85, 103, 234, 116, 120, 194, 206, 7, 176, 222,
  56, 6, 161, 159, 154, 231, 93, 229, 39, 107, 197, 136, 167, 52, 155, 228,
  209, 117, 218, 8, 107, 241, 32, 62, 53, 200, 238,
]);

const MERGED_DATA_KEY = 1871261153;
const MERGED_DATA_METADATA = [67371008, 404];
const QQ_HOST_FEATURE_STATE = {
  currentPtr: 17288,
  referencePtr: 17352,
  length: 64,
  nodeMismatchIndex: 1,
};

const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function createGatewayToken() {
  const length = 64 + crypto.randomInt(64);
  const bytes = crypto.randomBytes(length);
  let token = '';
  for (let i = 0; i < length; i++) {
    token += TOKEN_ALPHABET[bytes[i] % TOKEN_ALPHABET.length];
  }
  return `${token}=`;
}

export class GatewayTokenProvider {
  constructor() {
    this.pendingInitToken = '';
  }

  stageInitToken(value) {
    const token = String(value || '').trim();
    if (!token) return 0;
    if (token.length > 64 * 1024 || !/^[\x21-\x7E]+$/.test(token)) {
      throw new Error('TSDK 初始化凭据格式无效');
    }
    this.pendingInitToken = token;
    return token.length;
  }

  next() {
    if (!this.pendingInitToken) return createGatewayToken();
    const token = this.pendingInitToken;
    this.pendingInitToken = '';
    return token;
  }

  clear() {
    this.pendingInitToken = '';
  }
}

export class TsdkRuntime {
  constructor(options = {}) {
    this.wasmPath = options.wasmPath || path.resolve(process.cwd(), 'wasm', 'tsdk.wasm');
    this.dataDir = options.dataDir || path.resolve(process.cwd(), 'data', 'tsdk');
    this.memory = null;
    this.exports = null;
    this.initPromise = null;
    this.ready = false;
    this.destroyed = false;
    this.userBound = false;
    this.serverTimeGeneration = 0;
    this.warned = new Set();
  }

  warnOnce(key, message) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(`[TSDK] ${message}`);
  }

  view() {
    if (!this.memory) throw new Error('TSDK 内存尚未初始化');
    return new Uint8Array(this.memory.buffer);
  }

  ensureBounds(ptr, length) {
    const size = this.memory ? this.memory.buffer.byteLength : 0;
    if (
      !Number.isInteger(ptr) ||
      !Number.isInteger(length) ||
      ptr < 0 ||
      length < 0 ||
      ptr + length > size
    ) {
      throw new RangeError(`TSDK 内存越界: ptr=${ptr}, length=${length}, size=${size}`);
    }
  }

  readCString(ptr, maxLength = 1024 * 1024) {
    if (!ptr) return '';
    const view = this.view();
    this.ensureBounds(ptr, 1);
    const limit = Math.min(view.length, ptr + maxLength);
    let end = ptr;
    while (end < limit && view[end] !== 0) end++;
    if (end >= limit) throw new Error('TSDK 字符串未正常终止');
    return Buffer.from(view.subarray(ptr, end)).toString('utf8');
  }

  writeCString(value, ptr, capacity) {
    const data = Buffer.from(String(value ?? ''), 'utf8');
    if (!ptr || capacity <= data.length) return 0;
    this.ensureBounds(ptr, capacity);
    const view = this.view();
    view.set(data, ptr);
    view[ptr + data.length] = 0;
    return ptr;
  }

  writeBytes(value, ptr, capacity) {
    const data = Buffer.from(value || []);
    if (!ptr || capacity < data.length) return 0;
    this.ensureBounds(ptr, capacity);
    this.view().set(data, ptr);
    return data.length;
  }

  resolveDataPath(input) {
    const relative = String(input || '')
      .replaceAll('\\', '/')
      .replace(/^(?:qq|wx)file:\/\/usr(?:\/|$)/i, '')
      .replace(/^\/+/, '');
    const root = path.resolve(this.dataDir);
    const target = path.resolve(root, relative);
    if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
      throw new Error('TSDK 文件路径越出数据目录');
    }
    return target;
  }

  createImports() {
    return {
      a: {
        a: (exprPtr, filePtr, line, funcPtr) => {
          const expr = this.readCString(exprPtr);
          const file = this.readCString(filePtr) || 'unknown';
          const func = this.readCString(funcPtr);
          throw new Error(`TSDK assertion: ${expr} at ${file}:${line} ${func}`);
        },
        b: (filePtr, dataPtr, encodingPtr) => {
          try {
            const target = this.resolveDataPath(this.readCString(filePtr));
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, this.readCString(dataPtr), this.readCString(encodingPtr) || 'utf8');
            return 1;
          } catch (e) {
            this.warnOnce('write-file', `文件写入失败: ${e.message}`);
            return 0;
          }
        },
        c: (ptr, capacity) => {
          const stack = new Error('TSDK JavaScript stack').stack || '';
          return this.writeCString(stack, ptr, capacity) ? Buffer.byteLength(stack, 'utf8') + 1 : 0;
        },
        d: (ptr, capacity) => this.writeCString(TSDK_VERSION, ptr, capacity),
        e: () => {
          this.warnOnce('acevm', '服务端触发 ACEVM 检查，Node.js 环境不支持该任务');
          return 0;
        },
        f: () => {},
        g: (filePtr, outputPtr, capacity, encodingPtr) => {
          try {
            const data = fs.readFileSync(
              this.resolveDataPath(this.readCString(filePtr)),
              this.readCString(encodingPtr) || 'utf8'
            );
            return this.writeCString(data, outputPtr, capacity);
          } catch {
            return 0;
          }
        },
        h: (clockId, _low, _high, outputPtr) => {
          if (clockId < 0 || clockId > 3) return 28;
          const value = Math.round((clockId === 0 ? Date.now() : performance.now()) * 1e6);
          this.ensureBounds(outputPtr, 8);
          const view = new Uint32Array(this.memory.buffer);
          view[outputPtr >> 2] = value >>> 0;
          view[(outputPtr + 4) >> 2] = Math.floor(value / 0x100000000) >>> 0;
          return 0;
        },
        i: (ptr, capacity) => this.writeCString(QQ_USER_DATA_PATH, ptr, capacity),
        j: (ptr, capacity) => this.writeCString(QQ_DEVICE_TEXT, ptr, capacity),
        k: (ptr, capacity) => this.writeBytes(RUNTIME_TABLE, ptr, capacity),
        l: () => 0,
        m: (ptr, capacity) => this.writeCString(QQ_APP_ID, ptr, capacity),
        n: (ptr, capacity) => this.writeCString(QQ_APP_ID, ptr, capacity),
        o: () => {},
        p: (filePtr) => {
          try {
            const stat = fs.statSync(this.resolveDataPath(this.readCString(filePtr)));
            return (
              this.exports?.y(
                stat.mode,
                Math.min(0x7fffffff, stat.size),
                Math.floor(stat.atimeMs),
                Math.floor(stat.mtimeMs)
              ) || 0
            );
          } catch {
            return 0;
          }
        },
        q: (outputPtr) => {
          const generation = ++this.serverTimeGeneration;
          this.ensureBounds(outputPtr, 4);
          new Int32Array(this.memory.buffer)[outputPtr >> 2] = Math.floor(Date.now() / 1000);
          https
            .get('https://api.anticheatexpert.com/test', { timeout: 3000 }, (response) => {
              response.resume();
              if (generation !== this.serverTimeGeneration || !this.memory) return;
              const parsed = Date.parse(response.headers.date || '');
              new Int32Array(this.memory.buffer)[outputPtr >> 2] = parsed ? Math.floor(parsed / 1000) : 0;
            })
            .on('error', () => {});
          return 1;
        },
        r: (size) => {
          throw new Error(`TSDK 内存扩展失败: ${size}`);
        },
        s: () => Date.now(),
        t: (filePtr, dataPtr, encodingPtr) => {
          try {
            const target = this.resolveDataPath(this.readCString(filePtr));
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.appendFileSync(target, this.readCString(dataPtr), this.readCString(encodingPtr) || 'utf8');
            return 1;
          } catch {
            return 0;
          }
        },
        u: () => {
          throw new Error('TSDK aborted');
        },
        v: (ptr, length) => {
          try {
            this.ensureBounds(ptr, length);
            const report = JSON.parse(Buffer.from(this.view().subarray(ptr, ptr + length)).toString('utf8'));
            const req = https.request(
              'https://api.anticheatexpert.com/tqos',
              {
                method: 'POST',
                headers: report.headers || {},
                timeout: 5000,
              },
              (res) => res.resume()
            );
            req.on('error', (e) => this.warnOnce('tqos', `TSDK TQOS 上报失败: ${e.message}`));
            req.end(typeof report.message === 'string' ? report.message : JSON.stringify(report.message ?? {}));
            return 0;
          } catch (e) {
            this.warnOnce('tqos', `TSDK TQOS 数据无效: ${e.message}`);
            return 0;
          }
        },
      },
    };
  }

  async init() {
    if (this.ready) return;
    if (this.initPromise) return this.initPromise;
    if (this.destroyed) throw new Error('TSDK 运行时已销毁');

    this.initPromise = (async () => {
      if (!fs.existsSync(this.wasmPath)) {
        throw new Error(`未找到 wasm/tsdk.wasm: ${this.wasmPath}`);
      }
      const wasm = fs.readFileSync(this.wasmPath);
      const hash = crypto.createHash('sha256').update(wasm).digest('hex');
      if (hash !== TSDK_SHA256) {
        throw new Error(`TSDK 文件 SHA256 不匹配: ${hash}`);
      }
      fs.mkdirSync(this.dataDir, { recursive: true });

      const { instance } = await WebAssembly.instantiate(wasm, this.createImports());
      if (this.destroyed) throw new Error('TSDK 初始化已取消');
      this.exports = instance.exports;
      this.memory = this.exports.w;
      if (!(this.memory instanceof WebAssembly.Memory)) {
        throw new Error('TSDK memory 导出不兼容');
      }

      const [metadataPtr, metadataLength] = MERGED_DATA_METADATA;
      this.ensureBounds(metadataPtr, metadataLength);
      this.exports.__mergewasm_shared____wasm_decrypt_strings(metadataPtr, metadataLength, MERGED_DATA_KEY);
      this.exports.decrypt_all_data();
      this.exports.x();

      const appKey = this.allocCString(TSDK_APP_KEY);
      try {
        this.exports.G(TSDK_GAME_ID, appKey.ptr);
      } finally {
        this.free(appKey.ptr);
      }

      this.ready = true;
      console.log(`[TSDK] 初始化成功: ${TSDK_VERSION} (qq)`);
    })().catch((err) => {
      this.ready = false;
      this.exports = null;
      this.memory = null;
      this.initPromise = null;
      throw err;
    });

    return this.initPromise;
  }

  assertReady() {
    if (!this.ready || !this.exports || !this.memory || this.destroyed) {
      throw new Error('TSDK 尚未就绪');
    }
  }

  normalizeQqHostFeatureState() {
    const { currentPtr, referencePtr, length, nodeMismatchIndex } = QQ_HOST_FEATURE_STATE;
    this.ensureBounds(currentPtr, length);
    this.ensureBounds(referencePtr, length);
    const view = this.view();
    const mismatches = [];
    for (let i = 0; i < length; i++) {
      if (view[currentPtr + i] !== view[referencePtr + i]) mismatches.push(i);
    }
    if (mismatches.length === 0) return;
    const currentValue = view[currentPtr + nodeMismatchIndex];
    const referenceValue = view[referencePtr + nodeMismatchIndex];
    if (
      mismatches.length !== 1 ||
      mismatches[0] !== nodeMismatchIndex ||
      currentValue !== ((referenceValue + 1) & 0xff)
    ) {
      throw new Error('TSDK QQ 宿主特征布局与已验证版本不一致');
    }
    view[currentPtr + nodeMismatchIndex] = referenceValue;
  }

  alloc(length) {
    const size = Math.max(1, Math.floor(Number(length) || 0));
    const ptr = this.exports.A(size);
    if (!ptr) throw new Error(`TSDK 分配内存失败: ${size}`);
    this.ensureBounds(ptr, size);
    return ptr;
  }

  allocBytes(value) {
    const data = Buffer.from(value || []);
    const ptr = this.alloc(data.length || 1);
    if (data.length) this.view().set(data, ptr);
    return { ptr, length: data.length };
  }

  allocCString(value) {
    const data = Buffer.from(String(value), 'utf8');
    const ptr = this.alloc(data.length + 1);
    this.view().set(data, ptr);
    this.view()[ptr + data.length] = 0;
    return { ptr, length: data.length };
  }

  free(ptr) {
    if (ptr && this.exports) this.exports.B(ptr);
  }

  encryptBuffer(value) {
    this.assertReady();
    const input = this.allocBytes(value);
    try {
      this.exports.ba(input.ptr, input.length);
      this.ensureBounds(input.ptr, input.length);
      return Buffer.from(this.view().subarray(input.ptr, input.ptr + input.length));
    } finally {
      this.free(input.ptr);
    }
  }

  bindUser(openId) {
    this.assertReady();
    const value = String(openId || '').trim();
    if (!value || this.userBound) return;
    const input = this.allocCString(value);
    try {
      this.exports.G(TSDK_GAME_ID, input.ptr);
      this.userBound = true;
    } finally {
      this.free(input.ptr);
    }
  }

  getEncryptedInitInfo() {
    this.assertReady();
    this.normalizeQqHostFeatureState();
    const ptr = this.exports.H();
    return ptr ? this.readCString(ptr, 64 * 1024) : '';
  }

  getDataToServer() {
    this.assertReady();
    const lengthPtr = this.alloc(4);
    try {
      new Int32Array(this.memory.buffer)[lengthPtr >> 2] = 0;
      const dataPtr = this.exports.N(lengthPtr);
      const length = new Int32Array(this.memory.buffer)[lengthPtr >> 2];
      if (!dataPtr || length <= 0) return Buffer.alloc(0);
      this.ensureBounds(dataPtr, length);
      return Buffer.from(this.view().subarray(dataPtr, dataPtr + length));
    } finally {
      this.free(lengthPtr);
    }
  }

  sendDataFromServer(value) {
    this.assertReady();
    const input = this.allocBytes(value);
    try {
      this.exports.O(input.ptr, input.length);
    } finally {
      this.free(input.ptr);
    }
  }

  heartbeatTick() {
    this.assertReady();
    this.exports.M();
  }

  processReceivedData() {
    this.assertReady();
    this.exports.P();
  }

  sendStatus() {
    this.assertReady();
    this.exports.E();
  }

  detectSpeedHack(elapsedMs) {
    this.assertReady();
    this.exports.fa(Math.max(0, Math.floor(elapsedMs)));
  }

  destroy() {
    this.ready = false;
    this.destroyed = true;
    this.userBound = false;
    this.serverTimeGeneration++;
    this.exports = null;
    this.memory = null;
    this.initPromise = null;
  }
}
