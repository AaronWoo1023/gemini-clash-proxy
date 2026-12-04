# gemini-clash-proxy

Antigravity（AGY）的**按需本地代理插件**：零外部运行时依赖（纯 Node.js >= 20），提供规则分流引擎、本地 HTTP/SOCKS5 混合入站端口、独立 Web 控制面板与 MCP 工具集成。

> **免责声明与使用条款**
> 本插件仅提供**软件层面的本地请求转发、规则分流与管理界面**，不提供任何节点、订阅、账号或服务器。使用者须自行确保订阅来源与使用行为符合所在地法律法规及所属组织规范，作者不承担任何责任。

---

## 目录结构

```text
gemini-clash-proxy/
├── plugin.json                 # Antigravity 插件清单
├── mcp_config.json             # Stdio MCP Server 配置（clash-proxy）
├── rules/AGENTS.md             # 指导 Agent 按需使用 proxy_fetch / 环境变量
├── skills/clash-proxy/SKILL.md # 代理管理工作流技能
├── src/
│   ├── config.mjs              # 原子落盘、损坏配置隔离、数据目录管理
│   ├── yaml.mjs                # Clash YAML 与 URI/Base64 订阅解析器
│   ├── rules.mjs               # Clash 规则引擎（含诊断信息与 CN/内网内置表）
│   ├── connectors.mjs          # 上游连接器（HTTP/HTTPS/SOCKS5/Trojan/SS AEAD）
│   ├── proxy-core.mjs          # 混合入站代理、Auto RTT 探活、测速、决策日志
│   ├── panel-server.mjs        # 本地 Web 面板后端（回环校验 + 随机 Token 鉴权）
│   ├── panel-cli.mjs           # 独立启动 Web 面板入口
│   └── mcp-server.mjs          # Stdio JSON-RPC 2.0 MCP Server
├── web/index.html              # 本地 Web 控制面板前端
└── tests/                      # 离线单元测试与集成测试
```

## 安装到 Antigravity

将本目录软链接或复制到 Antigravity 的插件目录（例如项目级 `.agents/plugins/gemini-clash-proxy` 或全局 `~/.gemini/config/plugins/gemini-clash-proxy`），或在 `plugins.json` 中显式注册本目录路径。

## 暴露的 MCP 工具

- `proxy_control`：`status` / `on` / `off` / `mode`（`auto` | `on` | `off`） / `node` / `refresh` / `panel` / `env`
- `proxy_fetch`：按需通过代理/规则引擎抓取 HTTP(S) 正文（若代理关闭会自动开启并保持开启）
- `proxy_test`：直连 vs 代理连通性对比（`connectivity`）、全节点延迟（`latency`）、带宽采样（`bandwidth`）

## 自检

```powershell
npm test
```
