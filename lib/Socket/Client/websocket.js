import WebSocket from 'ws';
import { DEFAULT_ORIGIN } from '../../Defaults/index.js';
import { AbstractSocketClient } from './types.js';
const CLOSE_GRACE_MS = 2_000;
export class WebSocketClient extends AbstractSocketClient {
    constructor() {
        super(...arguments);
        this.socket = null;
        this.restartPromise = null;
    }
    get isOpen() {
        return this.socket?.readyState === WebSocket.OPEN;
    }
    get isClosed() {
        return this.socket === null || this.socket?.readyState === WebSocket.CLOSED;
    }
    get isClosing() {
        return this.socket === null || this.socket?.readyState === WebSocket.CLOSING;
    }
    get isConnecting() {
        return this.socket?.readyState === WebSocket.CONNECTING;
    }
    connect() {
        if (this.socket) {
            return;
        }
        const socket = new WebSocket(this.url, {
            origin: DEFAULT_ORIGIN,
            headers: this.config.options?.headers,
            handshakeTimeout: this.config.connectTimeoutMs,
            timeout: this.config.connectTimeoutMs,
            agent: this.config.agent
        });
        this.socket = socket;
        socket.setMaxListeners(0);
        const events = ['close', 'error', 'upgrade', 'message', 'open', 'ping', 'pong', 'unexpected-response'];
        for (const event of events) {
            socket.on(event, (...args) => {
                if (this.socket === socket) {
                    this.emit(event, ...args);
                }
            });
        }
    }
    restart() {
        if (this.restartPromise) {
            return this.restartPromise;
        }
        const restartPromise = this.restartSocket();
        this.restartPromise = restartPromise;
        restartPromise.then(() => {
            if (this.restartPromise === restartPromise) {
                this.restartPromise = null;
            }
        }, () => {
            if (this.restartPromise === restartPromise) {
                this.restartPromise = null;
            }
        });
        return restartPromise;
    }
    async restartSocket() {
        const oldSocket = this.socket;
        if (!oldSocket || oldSocket.readyState === WebSocket.CLOSED) {
            if (this.socket === oldSocket) {
                this.socket = null;
            }
            this.connect();
            return;
        }
        const closeTimeoutMs = Number.isFinite(this.config?.restartCloseTimeoutMs)
            ? Math.max(0, this.config.restartCloseTimeoutMs)
            : 1000;
        await new Promise(resolve => {
            let settled = false;
            const finish = () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                oldSocket.removeListener?.('close', onClose);
                resolve();
            };
            const onClose = () => finish();
            const timer = setTimeout(finish, closeTimeoutMs);
            oldSocket.once('close', onClose);
            oldSocket.terminate();
        });
        if (this.socket === oldSocket) {
            this.socket = null;
        }
        this.connect();
    }
    async close() {
        const socket = this.socket;
        if (!socket) {
            return;
        }
        if (socket.readyState === WebSocket.CLOSED) {
            if (this.socket === socket) {
                this.socket = null;
            }
            return;
        }
        await new Promise(resolve => {
            let settled = false;
            const finish = () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(graceTimer);
                socket.off('close', finish);
                resolve();
            };
            // ws waits 30s for a peer's close frame before force-closing; on
            // a half-open TCP connection that stalls end()/reconnect for 30s.
            // Terminate after a short grace window (upstream #3316).
            const graceTimer = setTimeout(() => {
                socket.terminate();
                if (socket.readyState === WebSocket.CLOSED) {
                    finish();
                }
            }, CLOSE_GRACE_MS);
            graceTimer.unref?.();
            socket.once('close', finish);
            socket.close();
            if (socket.readyState === WebSocket.CLOSED) {
                finish();
            }
        });
        if (this.socket === socket) {
            this.socket = null;
        }
    }
    send(str, cb) {
        if (!this.socket) {
            cb?.(new Error('WebSocket is not open'));
            return false;
        }
        this.socket.send(str, cb);
        return true;
    }
}
//# sourceMappingURL=websocket.js.map
