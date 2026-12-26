// @bridge-module: wake.js
// Notifications are hints, never assignments. Only an authenticated /wait may
// advance the cursor; in particular, check again after every WS handshake.
class AgentWakeChannel {
  constructor() {
    this.transport = null;
    this.socket = null;
    this.ready = false;
    this.pending = false;
    this.awaitingHint = null;
    this.retryAt = 0;
    this.failures = 0;
  }

  query(sinceId, maxSeconds = 25) {
    // Older Hubs treated timeout=0 as 25 seconds. Bound capability discovery
    // to one second there, while a new Hub responds to immediate=1 instantly.
    const timeout = this.transport === 'legacy' ? maxSeconds : (this.transport ? 0 : 1);
    this.pending = false;
    return {
      timeout,
      path: '/wait?sinceId=' + sinceId + '&timeout=' + timeout + (this.transport ? '' : '&immediate=1'),
    };
  }

  observe(data) {
    this.transport = data?.wakeTransport === 'ws-ticket' ? 'ws-ticket' : 'legacy';
    if (this.transport === 'legacy' && this.socket) this.close();
  }

  notify() {
    this.pending = true;
    this.awaitingHint?.();
  }

  close() {
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    clearTimeout(this.watchdog);
    clearInterval(this.heartbeat);
    // An empty close frame surfaces as reserved status 1005 on workerd.
    // An explicit normal closure lets one-shot hosts exit after the ACK.
    try { socket?.close(1000); } catch { /* already disconnected */ }
    this.awaitingHint?.();
  }

  backoff() {
    this.failures += 1;
    this.retryAt = Date.now() + computeBackoffMs(this.failures, 2_000, 300_000);
  }

  connect(url) {
    const socket = new WebSocket(url);
    this.socket = socket;
    const disconnect = () => {
      if (this.socket !== socket) return;
      this.backoff();
      this.close();
      this.notify();
    };
    this.watchdog = setTimeout(disconnect, 8_000);
    socket.addEventListener('close', disconnect);
    socket.addEventListener('error', disconnect);
    socket.addEventListener('message', ({ data }) => {
      if (this.socket !== socket || typeof data !== 'string') return;
      if (this.ready && data === 'pong') {
        clearTimeout(this.watchdog);
        // A socket that repeatedly opens and drops should still back off.
        this.failures = 0;
        return;
      }
      let kind;
      try { kind = JSON.parse(data)?.kind; } catch { return; }
      if (!this.ready && kind === 'connected') {
        clearTimeout(this.watchdog);
        this.ready = true;
        this.heartbeat = setInterval(() => {
          // The DO auto-response pair handles this without waking the object.
          this.watchdog = setTimeout(disconnect, 15_000);
          try { socket.send('ping'); } catch { disconnect(); }
        }, 60_000);
        this.notify();
      } else if (this.ready && kind === 'wake') {
        this.notify();
      }
    });
  }

  async idle(opts, token, signal) {
    if (signal.aborted || this.transport === 'legacy') return;
    if (!token || typeof globalThis.WebSocket !== 'function') {
      await sleepAbortable(30_000, signal);
      return;
    }
    if (!this.socket) {
      // While the upgrade route is unavailable, check the feed every 30s.
      // Ticket attempts themselves back off independently for up to 5 minutes.
      if (this.retryAt > Date.now()) {
        await sleepAbortable(Math.min(30_000, this.retryAt - Date.now()), signal);
        if (signal.aborted || Date.now() < this.retryAt) return;
      }
      try {
        const result = await lifecycleRequest(opts, token, '/ws-ticket', {}, { signal, timeoutMs: 8_000 });
        if (signal.aborted) return;
        const ticket = result.data?.ticket;
        if (!result.ok || typeof ticket !== 'string' || !ticket || ticket === token) {
          this.backoff();
          const pause = quotaRetryMs(result);
          if (pause) await sleepAbortable(pause, signal);
          // Confirm a revoked or dissolved session through /wait.
          return;
        }
        const url = new URL(hubApiBase(opts) + '/ws');
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        url.search = new URLSearchParams({ ticket }).toString();
        this.connect(url);
      } catch {
        // Never print the WS URL or a ticket from an upgrade error.
        if (!signal.aborted) this.backoff();
        return;
      }
    }
    // Coalesce hints while /wait or the model is running. A hint arriving
    // during a fetch is remembered until the next authoritative query.
    if (this.pending || signal.aborted) return;
    await new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener('abort', done);
        this.awaitingHint = null;
        resolve();
      };
      this.awaitingHint = done;
      signal.addEventListener('abort', done, { once: true });
    });
  }
}
