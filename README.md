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
│   ├── proxy-core.mjs          # 混合入站代理、规则/代理双模式分流、测速、决策日志
│   ├── panel-server.mjs        # 本地 Web 面板后端（回环校验 + 随机 Token 鉴权）
│   └── panel-cli.mjs           # 本地代理与 Web 面板启动入口
├── web/index.html              # 本地 Web 控制面板前端（含结构化自定义规则编辑器与语法参考）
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
> - **分流模式与规则优先级**：
>   - **规则模式（`rule`，默认）**：代理开关开启时先执行统一规则引擎，命中规则按规则动作执行，未命中流量走**直连**。
>   - **代理模式（`proxy`）**：代理开关开启时先执行统一规则引擎，命中规则按规则动作执行（包括自定义与订阅的 `DIRECT`/`REJECT` 及内置国内/内网直连），未命中流量走**代理**。
>   - **代理关闭（`enabled: false`）**：无论何种模式，所有流量直连。
>   - **匹配优先级**：`excludeRules` → 自定义规则（`PROXY`/`DIRECT`/`REJECT`）→ 订阅规则（`DIRECT`/`REJECT`）→ 内置国内/内网直连 → 当前模式兜底。旧配置中的 `auto` / `on` / `off` 会在启动时自动迁移。

### 2. 自定义规则

Web 面板提供**结构化自定义规则编辑器**，支持按「代理 / 直连 / 拒绝」分组展示与行内编辑，并与「原始文本」模式双向同步：
- **规则格式**：`TYPE,PATTERN,ACTION`（`MATCH` 为 `MATCH,ACTION`），支持 `#` 注释行。
- **支持类型**：`DOMAIN`、`DOMAIN-SUFFIX`、`DOMAIN-KEYWORD`、`IP-CIDR`、`IP-CIDR6`、`GEOIP`、`MATCH`。
- **支持动作**：`PROXY`、`DIRECT`、`REJECT`。
- **注意**：`IP-CIDR` 须带掩码前缀（单个 IPv4 地址写 `/32`，如 `IP-CIDR,192.168.201.78/32,DIRECT`；单个 IPv6 写 `/128`）。

### 3. 生成桌面快捷方式（自动静默拉起代理）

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
