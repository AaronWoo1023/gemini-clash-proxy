import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  ShortcutValidationError,
  createAppShortcut,
  listAppShortcuts,
  deleteAppShortcut,
  pickExeFile,
} from './shortcuts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIR = path.resolve(__dirname, '..', 'web');

export class PanelInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PanelInputError';
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const lower = hostHeader.trim().toLowerCase();
  // Strip port
  const hostname = lower.startsWith('[')
    ? lower.slice(0, lower.indexOf(']') + 1)
    : lower.split(':')[0];
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new PanelInputError('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new PanelInputError('JSON body must be an object'));
        }
        resolve(parsed);
      } catch {
        reject(new PanelInputError('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export class PanelServer {
  constructor(proxyCore, { webDir = DEFAULT_WEB_DIR, logger = console, onShutdown = null } = {}) {
    this.core = proxyCore;
    this.webDir = fs.realpathSync(webDir);
    this.logger = logger;
    this.onShutdown = onShutdown;
    this.token = crypto.randomBytes(24).toString('hex');
    this.server = null;
    this.port = 0;
  }

  getUrl() {
    if (!this.port) return null;
    return `http://127.0.0.1:${this.port}/`;
  }

  _verifyToken(headerVal) {
    if (!headerVal || typeof headerVal !== 'string') return false;
    const expected = Buffer.from(this.token, 'utf8');
    const actual = Buffer.from(headerVal, 'utf8');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  _checkOriginAndHost(req) {
    const hostHeader = req.headers.host;
    if (!isLoopbackHostHeader(hostHeader)) {
      return false;
    }
    const secFetchSite = req.headers['sec-fetch-site'];
    if (secFetchSite === 'cross-site') {
      return false;
    }
    const origin = req.headers.origin;
    if (origin) {
      try {
        const originUrl = new URL(origin);
        if (originUrl.host.toLowerCase() !== hostHeader.trim().toLowerCase()) {
          return false;
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  _sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  async _handleApi(req, res, pathname) {
    if (!this._verifyToken(req.headers['x-clash-proxy-token'])) {
      this._sendJson(res, 403, { ok: false, error: 'forbidden' });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      this._sendJson(res, 200, { ok: true, state: this.core.getStateSnapshot() });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/traffic') {
      this._sendJson(res, 200, {
        ok: true,
        decisions: this.core.decisionLogs,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/shortcuts') {
      const shortcuts = await listAppShortcuts(this.core.store.dataDir);
      this._sendJson(res, 200, {
        ok: true,
        shortcuts,
        platform: process.platform,
      });
      return;
    }

    if (req.method !== 'POST') {
      this._sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return;
    }

    const body = await readJsonBody(req);

    if (pathname === '/api/toggle') {
      const next = typeof body.enabled === 'boolean' ? body.enabled : !this.core.store.panel.enabled;
      this.core.setEnabled(next);
      this._sendJson(res, 200, { ok: true, enabled: this.core.store.panel.enabled });
      return;
    }

    if (pathname === '/api/mode') {
      if (!['rule', 'proxy'].includes(body.mode)) {
        throw new PanelInputError('mode must be rule or proxy');
      }
      this.core.setMode(body.mode);
      this._sendJson(res, 200, { ok: true, mode: this.core.store.panel.mode });
      return;
    }

    if (pathname === '/api/node') {
      if (typeof body.name !== 'string' || !body.name.trim()) {
        throw new PanelInputError('name is required');
      }
      try {
        const node = this.core.selectNode(body.name.trim());
        this._sendJson(res, 200, { ok: true, selectedNode: node.name });
      } catch (err) {
        throw new PanelInputError(err.message);
      }
      return;
    }

    if (pathname === '/api/settings') {
      const prevPort = this.core.store.panel.listenPort;
      try {
        this.core.updateSettings(body);
      } catch (err) {
        throw new PanelInputError(err.message);
      }
      if (body.listenPort !== undefined && this.core.store.panel.listenPort !== prevPort && this.core.inboundServer) {
        await this.core.stopInbound();
        await this.core.startInbound();
      }
      this._sendJson(res, 200, { ok: true, state: this.core.getStateSnapshot() });
      return;
    }

    if (pathname === '/api/decisions/clear') {
      this.core.clearDecisions();
      this._sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/api/subscription/refresh') {
      const url = typeof body.url === 'string' ? body.url.trim() : '';
      const result = await this.core.refreshSubscription(url || undefined);
      this._sendJson(res, 200, { ok: true, result, state: this.core.getStateSnapshot() });
      return;
    }

    if (pathname === '/api/test/connectivity') {
      const url = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : undefined;
      const result = await this.core.testConnectivity(url);
      this._sendJson(res, 200, { ok: true, result });
      return;
    }

    if (pathname === '/api/test/latency') {
      const nodeName = typeof body.node === 'string' ? body.node.trim() : '';
      if (nodeName) {
        const found = this.core.nodes.find((n) => n.name === nodeName);
        if (!found) {
          throw new PanelInputError(`Node not found: ${nodeName}`);
        }
        const result = await this.core.testNodeLatency(found);
        this._sendJson(res, 200, { ok: true, result });
        return;
      }
      const results = await this.core.testAllNodes();
      this._sendJson(res, 200, { ok: true, results });
      return;
    }

    if (pathname === '/api/test/bandwidth') {
      const nodeName = typeof body.node === 'string' ? body.node.trim() : undefined;
      const result = await this.core.testBandwidth(nodeName);
      this._sendJson(res, 200, { ok: true, result });
      return;
    }

    if (pathname === '/api/shortcuts/pick') {
      try {
        const picked = await pickExeFile();
        this._sendJson(res, 200, { ok: true, path: picked });
      } catch (err) {
        if (err instanceof ShortcutValidationError) throw new PanelInputError(err.message);
        throw err;
      }
      return;
    }

    if (pathname === '/api/shortcuts/create') {
      try {
        const shortcut = await createAppShortcut({
          dataDir: this.core.store.dataDir,
          nodePath: process.execPath,
          name: body.name,
          exePath: body.exePath,
          extraArgs: body.extraArgs || '',
          passProxyFlag: body.passProxyFlag !== false,
        });
        const shortcuts = await listAppShortcuts(this.core.store.dataDir);
        this._sendJson(res, 200, { ok: true, shortcut, shortcuts });
      } catch (err) {
        if (err instanceof ShortcutValidationError) throw new PanelInputError(err.message);
        throw err;
      }
      return;
    }

    if (pathname === '/api/shortcuts/delete') {
      try {
        await deleteAppShortcut(this.core.store.dataDir, body.id);
        const shortcuts = await listAppShortcuts(this.core.store.dataDir);
        this._sendJson(res, 200, { ok: true, shortcuts });
      } catch (err) {
        if (err instanceof ShortcutValidationError) throw new PanelInputError(err.message);
        throw err;
      }
      return;
    }

    if (pathname === '/api/shutdown') {
      if (typeof this.onShutdown !== 'function') {
        throw new PanelInputError('shutdown is not supported in embedded mode');
      }
      this._sendJson(res, 200, { ok: true, message: 'shutting down' });
      setTimeout(() => {
        Promise.resolve(this.onShutdown()).catch(() => {});
      }, 50);
      return;
    }

    this._sendJson(res, 404, { ok: false, error: 'not found' });
  }

  _handleStatic(res, pathname) {
    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidate = path.resolve(this.webDir, relPath);
    let realPath;
    try {
      realPath = fs.realpathSync(candidate);
    } catch {
      res.writeHead(404, { 'X-Content-Type-Options': 'nosniff' });
      res.end('Not Found');
      return;
    }

    // Traversal & symlink escape guard
    if (realPath !== this.webDir && !realPath.startsWith(this.webDir + path.sep)) {
      res.writeHead(403, { 'X-Content-Type-Options': 'nosniff' });
      res.end('Forbidden');
      return;
    }

    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      res.writeHead(404, { 'X-Content-Type-Options': 'nosniff' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(realPath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': mime,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "frame-ancestors 'self'",
      'Cache-Control': 'no-store',
    };

    if (path.basename(realPath) === 'index.html') {
      const html = fs.readFileSync(realPath, 'utf8').replace('__CLASH_PROXY_TOKEN__', this.token);
      res.writeHead(200, headers);
      res.end(html);
      return;
    }

    res.writeHead(200, headers);
    fs.createReadStream(realPath).pipe(res);
  }

  async start() {
    if (this.server) return this.port;
    const desiredPort = Number(this.core.store.panel.panelPort ?? 7898);

    const createPanelHttp = () =>
      http.createServer(async (req, res) => {
        if (req.method === 'OPTIONS') {
          res.writeHead(405, { 'X-Content-Type-Options': 'nosniff' });
          res.end('Method Not Allowed');
          return;
        }

        if (!this._checkOriginAndHost(req)) {
          this._sendJson(res, 403, { ok: false, error: 'forbidden host or cross-site origin' });
          return;
        }

        let pathname;
        try {
          const url = new URL(req.url || '/', `http://${req.headers.host}`);
          pathname = url.pathname;
        } catch {
          this._sendJson(res, 400, { ok: false, error: 'invalid request url' });
          return;
        }

        try {
          if (pathname.startsWith('/api/')) {
            await this._handleApi(req, res, pathname);
          } else {
            this._handleStatic(res, pathname);
          }
        } catch (err) {
          if (err instanceof PanelInputError) {
            this._sendJson(res, 400, { ok: false, error: err.message });
            return;
          }
          const ref = crypto.randomBytes(4).toString('hex');
          this.logger.error?.(`[panel-server] ref=${ref}`, err?.message || err);
          this._sendJson(res, 500, { ok: false, error: 'internal error', ref });
        }
      });

    const tryListen = (port) =>
      new Promise((resolve, reject) => {
        const srv = createPanelHttp();
        srv.once('error', (err) => {
          srv.close();
          reject(err);
        });
        srv.listen(port, '127.0.0.1', () => {
          this.server = srv;
          this.port = srv.address().port;
          resolve(this.port);
        });
      });

    try {
      return await tryListen(desiredPort);
    } catch (err) {
      if (desiredPort !== 0 && err?.code === 'EADDRINUSE') {
        return await tryListen(0);
      }
      throw err;
    }
  }

  async stop() {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.port = 0;
    await new Promise((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }
}
