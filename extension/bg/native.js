// Connection to the local helper (native messaging host com.videohelper.local).
// The helper does the actual downloading on this PC with yt-dlp + ffmpeg.

const HOST_NAME = 'com.videohelper.local';
// Keep the helper (and the yt-dlp it has loaded) warm for a while: later probes are faster.
const IDLE_DISCONNECT_MS = 5 * 60_000;
const MISSING_RETRY_MS = 15_000;

class NativeHost {
  constructor() {
    this.port = null;
    this.nextId = 1;
    this.pending = new Map(); // id -> {resolve, reject, timer}
    this.eventListeners = new Set();
    this.statusListeners = new Set();
    this.status = 'unknown'; // unknown | connecting | connected | missing | error
    this.statusMessage = '';
    this.info = null; // result of hello
    this.idleTimer = null;
    this.keepAliveReasons = new Set();
    this.lastMissingAt = 0;
    this.helloPromise = null;
  }

  onEvent(fn) {
    this.eventListeners.add(fn);
  }

  onStatus(fn) {
    this.statusListeners.add(fn);
  }

  setStatus(status, message = '') {
    if (this.status === status && this.statusMessage === message) return;
    this.status = status;
    this.statusMessage = message;
    for (const fn of this.statusListeners) {
      try {
        fn(status, message);
      } catch (e) {
        console.error(e);
      }
    }
  }

  get isConnected() {
    return !!this.port && this.status === 'connected';
  }

  // Keep the port (and therefore the service worker) alive while a reason is held.
  hold(reason) {
    this.keepAliveReasons.add(reason);
    clearTimeout(this.idleTimer);
  }

  release(reason) {
    this.keepAliveReasons.delete(reason);
    this.scheduleIdle();
  }

  scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (this.keepAliveReasons.size > 0 || this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.keepAliveReasons.size === 0 && this.pending.size === 0) this.disconnect();
    }, IDLE_DISCONNECT_MS);
  }

  connect() {
    if (this.port) return;
    this.setStatus('connecting');
    let port;
    try {
      port = chrome.runtime.connectNative(HOST_NAME);
    } catch (e) {
      this.handleDisconnect(String(e?.message || e));
      return;
    }
    this.port = port;
    port.onMessage.addListener((msg) => this.handleMessage(msg));
    port.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError?.message || '';
      if (this.port === port) this.handleDisconnect(err);
    });
  }

  handleDisconnect(errorMessage) {
    this.port = null;
    this.helloPromise = null;
    clearTimeout(this.idleTimer);
    const missing = /not found|forbidden|not exist|specified native messaging host/i.test(errorMessage);
    if (missing) {
      this.lastMissingAt = Date.now();
      this.setStatus('missing', errorMessage);
    } else if (errorMessage) {
      this.setStatus('error', errorMessage);
    } else {
      this.setStatus('unknown', '');
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(missing ? 'The local helper is not installed.' : errorMessage || 'The local helper stopped.'));
    }
    this.pending.clear();
    for (const fn of this.eventListeners) {
      try {
        fn({ event: '__disconnected', error: errorMessage, missing });
      } catch (e) {
        console.error(e);
      }
    }
  }

  disconnect() {
    if (!this.port) return;
    const port = this.port;
    this.port = null;
    try {
      port.disconnect();
    } catch {}
    this.handleDisconnect('');
  }

  handleMessage(msg) {
    if (msg && typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result ?? {});
      else p.reject(new Error(msg.error || 'Unknown helper error'));
      this.scheduleIdle();
      return;
    }
    if (msg && msg.event) {
      for (const fn of this.eventListeners) {
        try {
          fn(msg);
        } catch (e) {
          console.error(e);
        }
      }
    }
  }

  // Make sure the helper is running and answered hello. Returns info or throws.
  async ensure() {
    if (this.status === 'missing' && Date.now() - this.lastMissingAt < MISSING_RETRY_MS) {
      throw new Error('The local helper is not installed.');
    }
    if (this.isConnected && this.info) return this.info;
    if (!this.helloPromise) {
      this.helloPromise = (async () => {
        this.connect();
        const info = await this.rawRequest('hello', {}, 15_000);
        this.info = info;
        this.setStatus('connected');
        return info;
      })();
      this.helloPromise.catch(() => {
        this.helloPromise = null;
      });
    }
    return this.helloPromise;
  }

  rawRequest(cmd, args = {}, timeoutMs = 30_000) {
    if (!this.port) this.connect();
    if (!this.port) return Promise.reject(new Error(this.statusMessage || 'Could not start the local helper.'));
    const id = this.nextId++;
    clearTimeout(this.idleTimer);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The local helper did not answer "${cmd}" in time.`));
        this.scheduleIdle();
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.port.postMessage({ id, cmd, ...args });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  async request(cmd, args = {}, timeoutMs = 30_000) {
    await this.ensure();
    return this.rawRequest(cmd, args, timeoutMs);
  }

  // Ping without throwing; updates status. Used by the settings page.
  async check() {
    if (this.status === 'missing') this.lastMissingAt = 0;
    try {
      return await this.ensure();
    } catch {
      return null;
    }
  }

  snapshot() {
    return { status: this.status, message: this.statusMessage, info: this.info };
  }
}

export const native = new NativeHost();
