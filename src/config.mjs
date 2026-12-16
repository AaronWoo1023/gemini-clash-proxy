import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function getDataDir(overrideDir) {
  if (overrideDir) return overrideDir;
  if (process.env.CLASH_PROXY_DATA_DIR) return process.env.CLASH_PROXY_DATA_DIR;
  return path.join(os.homedir(), '.clash-proxy');
}

export const PANEL_MODES = ['rule', 'proxy'];

export function normalizePanelMode(mode) {
  if (mode === 'proxy' || mode === 'on') return 'proxy';
  return 'rule';
}

export const DEFAULT_PANEL = {
  enabled: false,
  mode: 'rule', // 'rule' | 'proxy'
  listenPort: 7897, // 0 = ephemeral loopback port for proxy inbound
  panelPort: 7898, // 0 = ephemeral loopback port for web panel
  auto: {
    directThresholdMs: 1500,
    cacheSeconds: 600,
  },
  extraRules: [
    'DOMAIN-SUFFIX,googleapis.com,PROXY',
    'DOMAIN-SUFFIX,google.com,PROXY',
    'DOMAIN-SUFFIX,gstatic.com,PROXY',
  ],
  excludeRules: [],
  latencyTestUrl: 'http://cp.cloudflare.com/generate_204',
  latencyTimeoutMs: 5000,
  bandwidthTestUrls: [
    'https://speed.cloudflare.com/__down?bytes=10485760',
    'https://proof.ovh.net/files/10Mb.dat',
  ],
  bandwidthTimeoutMs: 8000,
};

export const DEFAULT_STATE = {
  selectedNode: null,
};

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/**
 * Atomic write: temp file -> fsync -> rename, with 0600 permissions.
 */
export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on platforms where chmod is a no-op (Windows)
  }
}

/**
 * Read JSON safely; if corrupted, quarantine as *.corrupt-<timestamp> instead of silently dropping.
 */
export function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) {
    return structuredClone(fallback);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return deepMerge(structuredClone(fallback), parsed);
    }
    throw new Error('JSON root is not an object');
  } catch (err) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const corruptPath = `${filePath}.corrupt-${ts}`;
    try {
      fs.renameSync(filePath, corruptPath);
    } catch {
      // Ignore rename failure
    }
    return structuredClone(fallback);
  }
}

function deepMerge(target, source) {
  for (const [key, val] of Object.entries(source)) {
    if (
      val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      target[key] &&
      typeof target[key] === 'object' &&
      !Array.isArray(target[key])
    ) {
      deepMerge(target[key], val);
    } else if (val !== undefined) {
      target[key] = val;
    }
  }
  return target;
}

export class ConfigStore {
  constructor(dataDir) {
    this.dataDir = getDataDir(dataDir);
    ensureDir(this.dataDir);
    this.panelPath = path.join(this.dataDir, 'panel.json');
    this.statePath = path.join(this.dataDir, 'state.json');
    this.subPath = path.join(this.dataDir, 'subscription.yaml');
    this.subMetaPath = path.join(this.dataDir, 'subscription.meta.json');
    this.subUrlPath = path.join(this.dataDir, 'sub.url');

    const loadedPanel = readJsonSafe(this.panelPath, DEFAULT_PANEL);
    const normalizedMode = normalizePanelMode(loadedPanel.mode);
    this.panel = {
      ...DEFAULT_PANEL,
      ...loadedPanel,
      mode: normalizedMode,
    };
    if (loadedPanel.mode !== normalizedMode) {
      this.savePanel();
    }
    this.state = readJsonSafe(this.statePath, DEFAULT_STATE);
  }

  savePanel() {
    atomicWriteFile(this.panelPath, JSON.stringify(this.panel, null, 2) + '\n');
  }

  saveState() {
    atomicWriteFile(this.statePath, JSON.stringify(this.state, null, 2) + '\n');
  }

  getSubscriptionUrl() {
    if (!fs.existsSync(this.subUrlPath)) return '';
    return fs.readFileSync(this.subUrlPath, 'utf8').trim();
  }

  setSubscriptionUrl(url) {
    const trimmed = String(url || '').trim();
    if (!trimmed) {
      if (fs.existsSync(this.subUrlPath)) fs.unlinkSync(this.subUrlPath);
      return;
    }
    atomicWriteFile(this.subUrlPath, trimmed + '\n');
  }

  readSubscriptionRaw() {
    if (!fs.existsSync(this.subPath)) return '';
    return fs.readFileSync(this.subPath, 'utf8');
  }

  writeSubscriptionRaw(content) {
    atomicWriteFile(this.subPath, content);
    atomicWriteFile(
      this.subMetaPath,
      JSON.stringify({ updatedAt: new Date().toISOString() }, null, 2) + '\n'
    );
  }

  getSubscriptionMeta() {
    return readJsonSafe(this.subMetaPath, { updatedAt: null });
  }
}
