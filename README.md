# gemini-clash-proxy

独立的本地**按需代理工具**：零外部运行时依赖（纯 Node.js >= 20），提供 Clash 规则分流引擎、本地 HTTP/SOCKS5 混合入站端口、独立 Web 控制面板与桌面快捷启动脚本生成。

> **免责声明与使用条款**
> 本软件仅提供**本地请求转发、规则分流与管理界面**，不提供任何节点、订阅、账号或服务器。使用者须自行确保订阅来源与使用行为符合所在地法律法规及所属组织规范，作者不承担任何责任。

---

## 目录结构

```text
gemini-clash-proxy/
├── src/
│   ├── config.mjs              # 原子落盘、损坏配置隔离、数据目录管理（~/.clash-proxy）
│   ├── yaml.mjs                # Clash YAML 与 URI/Base64 订阅解析器
│   ├── rules.mjs               # Clash 规则引擎（含诊断信息与内网 CIDR / CN 常见域名内置表）
│   ├── connectors.mjs          # 上游连接器（HTTP/HTTPS/SOCKS5/Trojan/SS AEAD）
│   ├── proxy-core.mjs          # 混合入站代理、Auto RTT 探活、测速、决策日志
│   ├── panel-server.mjs        # 本地 Web 面板后端（回环校验 + 随机 Token 鉴权）
│   └── panel-cli.mjs           # 本地代理与 Web 面板启动入口
├── web/index.html              # 本地 Web 控制面板前端
├── scripts/setup-shortcuts.ps1 # 桌面快捷方式安装脚本（面板 + Antigravity / Antigravity IDE）
└── tests/                      # 离线单元测试与集成测试
```

## 启动方式

### 1. 直接启动本地代理与 Web 面板

```powershell
npm start
```

默认监听：
- 本地 HTTP/SOCKS5 混合代理端口：`127.0.0.1:7897`（可在面板修改，被占用时自动回落）
- 本地 Web 控制面板：`http://127.0.0.1:7898/`

> **首次使用提示**
> - 代理开关默认处于**关闭**状态（`enabled: false`，所有流量直连），请在 Web 面板导入订阅并开启代理。
> - **支持转发的上游协议**：`http`、`https`、`socks5`、`trojan`、`ss`（Shadowsocks AEAD：`aes-128-gcm`、`aes-256-gcm`、`chacha20-ietf-poly1305`）。`vmess://` 与 `vless://` 仅会从订阅中解析展示，暂不支持实际转发。
> - **分流规则行为**：仅执行订阅中的 `DIRECT` / `REJECT` 规则，订阅中的 `PROXY` 与策略组规则会被忽略并交由面板模式（`auto` 规则 + RTT 探活 / `on` 全代理 / `off` 全直连）处理。

### 2. 生成桌面快捷方式（自动静默拉起代理）

在仓库根目录执行以下命令，可自动检测本机 `node`、数据目录（`~/.clash-proxy`）及已安装的 Antigravity / Antigravity IDE 路径，并在桌面生成「Clash Proxy 面板」与应用代理启动快捷方式（双击应用时会自动在后台静默拉起代理；若目标应用已在运行，单实例进程可能会忽略新传入的代理参数）：

```powershell
npm run setup
```

如需自定义可执行文件路径，可直接传入参数：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-shortcuts.ps1 -AntigravityExe "C:\path\to\Antigravity.exe" -AntigravityIdeExe "E:\path\to\Antigravity IDE.exe"
```

## 自检

```powershell
npm test
```
