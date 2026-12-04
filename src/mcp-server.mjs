import readline from 'node:readline';
import { ProxyCore } from './proxy-core.mjs';
import { PanelServer } from './panel-server.mjs';

const SERVER_INFO = {
  name: 'gemini-clash-proxy',
  version: '1.0.0',
};

const TOOLS = [
  {
    name: 'proxy_control',
    description:
      'Control the on-demand local proxy: check status, toggle on/off, switch mode (auto/on/off), select node, refresh subscription, get Web Panel URL, or export HTTP_PROXY/HTTPS_PROXY environment variables.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'on', 'off', 'mode', 'node', 'refresh', 'panel', 'env'],
          description: 'Control action to perform.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'on', 'off'],
          description: 'Target mode when action is "mode".',
        },
        node: {
          type: 'string',
          description: 'Node name when action is "node".',
        },
        subscriptionUrl: {
          type: 'string',
          description: 'Optional subscription URL when action is "refresh".',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'proxy_fetch',
    description:
      'Fetch an HTTP/HTTPS URL through the on-demand proxy and rule engine. If the proxy is currently off, it enables it automatically and keeps it enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target HTTP(S) URL to fetch.' },
        method: { type: 'string', description: 'HTTP method (default GET).' },
        headers: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Optional request headers.',
        },
        body: { type: 'string', description: 'Optional request body.' },
        maxChars: {
          type: 'number',
          description: 'Maximum response body characters to return (default 16000).',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'proxy_test',
    description:
      'Run connectivity comparison (direct vs proxy), node latency tests, or bandwidth sampling.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['connectivity', 'latency', 'bandwidth'],
          description: 'Test type to run.',
        },
        node: { type: 'string', description: 'Optional node name for bandwidth test.' },
        url: { type: 'string', description: 'Optional URL for connectivity test.' },
      },
      required: ['target'],
    },
  },
];

export class McpProxyServer {
  constructor({ dataDir } = {}) {
    this.core = new ProxyCore({ dataDir });
    this.panel = new PanelServer(this.core, {
      logger: { error: (...args) => process.stderr.write(args.join(' ') + '\n') },
    });
    this.started = false;
  }

  async ensureStarted() {
    if (this.started) return;
    await this.core.startInbound();
    await this.panel.start();
    this.started = true;
  }

  async stop() {
    if (!this.started) return;
    await this.panel.stop();
    await this.core.stopInbound();
    this.started = false;
  }

  async handleToolCall(name, args = {}) {
    await this.ensureStarted();

    if (name === 'proxy_control') {
      const action = args.action;
      switch (action) {
        case 'status':
          return {
            panelUrl: this.panel.getUrl(),
            ...this.core.getStateSnapshot(),
          };
        case 'on':
          this.core.setEnabled(true);
          return { enabled: true, mode: this.core.store.panel.mode, ...this.core.getProxyEnv() };
        case 'off':
          this.core.setEnabled(false);
          return { enabled: false };
        case 'mode':
          if (!args.mode) throw new Error('mode is required when action="mode"');
          this.core.setMode(args.mode);
          return { enabled: this.core.store.panel.enabled, mode: this.core.store.panel.mode };
        case 'node': {
          if (!args.node) throw new Error('node is required when action="node"');
          const selected = this.core.selectNode(args.node);
          return { selectedNode: selected.name, type: selected.type };
        }
        case 'refresh':
          return await this.core.refreshSubscription(args.subscriptionUrl);
        case 'panel':
          return { panelUrl: this.panel.getUrl() };
        case 'env':
          return this.core.getProxyEnv();
        default:
          throw new Error(`Unknown action: ${action}`);
      }
    }

    if (name === 'proxy_fetch') {
      if (!args.url) throw new Error('url is required');
      if (!this.core.store.panel.enabled) {
        this.core.setEnabled(true);
      }
      const res = await this.core.proxyFetch(args.url, {
        method: args.method || 'GET',
        headers: args.headers || {},
        body: args.body,
      });
      const maxChars = Number.isFinite(Number(args.maxChars)) ? Math.max(100, Number(args.maxChars)) : 16000;
      const truncated = res.body.length > maxChars;
      return {
        url: res.url,
        status: res.status,
        decision: res.decision,
        node: res.node,
        truncated,
        body: truncated ? res.body.slice(0, maxChars) : res.body,
      };
    }

    if (name === 'proxy_test') {
      if (args.target === 'connectivity') {
        return await this.core.testConnectivity(args.url);
      }
      if (args.target === 'latency') {
        return await this.core.testAllNodes();
      }
      if (args.target === 'bandwidth') {
        return await this.core.testBandwidth(args.node);
      }
      throw new Error(`Unknown test target: ${args.target}`);
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    try {
      if (method === 'initialize') {
        await this.ensureStarted();
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        };
      }

      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
      }

      if (method === 'tools/call') {
        const result = await this.handleToolCall(params?.name, params?.arguments || {});
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          },
        };
      }

      if (id !== undefined) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
      }
      return null;
    } catch (err) {
      if (id === undefined) return null;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Error: ${err.message}` }],
        },
      };
    }
  }
}

// Run stdio transport when executed directly
const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith('mcp-server.mjs') || process.argv[1].includes('mcp-server.mjs'));

if (isMain || process.argv.includes('-e') || process.env.PLUGIN_ROOT) {
  const server = new McpProxyServer();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      const reply = await server.handleMessage(msg);
      if (reply) {
        process.stdout.write(JSON.stringify(reply) + '\n');
      }
    } catch (err) {
      process.stderr.write(`[mcp-server] parse error: ${err.message}\n`);
    }
  });

  rl.on('close', async () => {
    await server.stop();
    process.exit(0);
  });
}
