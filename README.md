# QR-CodePorter · 二维码搬运工

手机扫码 → 浏览器 P2P 二进制直传 → 电脑端矢量重绘清晰二维码。

全程在浏览器里完成，不需要下载 App，不需要后端服务器，整站是纯静态文件，可以直接部署到 **GitHub Pages**。

![电脑端](docs/screenshots/pc-render.png)

---

## 它解决什么问题

很多场合你会得到一张「看得见、但不够清晰」的二维码：纸质传单上的小码、别人屏幕上的截图、投影仪上的会议码。
你想把它放大、打印、存档，或者提取里面真正的内容——但截图放大就糊，重新生成又可能改变原始字节。

QR-CodePorter 的做法是：

1. **手机只做「哑扫描器」**：用浏览器摄像头识别二维码，取 `rawBytes` / `binaryData`，**不取** 经过 UTF-8 解码的文本；
2. **传输走原生二进制**：WebRTC DataChannel 设置 `binaryType = "arraybuffer"`，直接发送 `Uint8Array`，**不做 Base64**；
3. **电脑端矢量重绘**：把原始字节重新按 Byte 模式编码，用 SVG 画出来——任意缩放、任意高分屏都锐利。

中间任何一步都没有「字符串中转」和「位图放大」，所以字节不会变，清晰度也不会丢。

---

## 在线体验

部署到 GitHub Pages 后：

- 电脑打开 `https://<你的用户名>.github.io/QR-CodePorter/pc.html`
- 手机用系统相机扫描电脑上的配对码，会直接打开手机端并自动配对
- 手机扫描任意二维码 → 点「发送到电脑」→ 电脑端立即以 SVG 重绘

> 摄像头受浏览器安全策略限制，必须运行在 **HTTPS 或 localhost**。GitHub Pages 默认 HTTPS，正好满足。

---

## 工作原理

```mermaid
sequenceDiagram
    autonumber
    participant PC as 电脑端 pc.html
    participant Phone as 手机端 phone.html

    PC->>PC: createOffer() + 等待 ICE 收集完成
    PC-->>Phone: 配对二维码（内含 phone.html#o=压缩后的 SDP）
    Phone->>Phone: 解析 offer，createAnswer() + 收集 ICE
    Phone-->>PC: 应答码二维码（电脑摄像头扫描，或复制粘贴）
    PC->>Phone: setRemoteDescription(answer)
    Note over PC,Phone: DTLS 加密的 DataChannel 建立（P2P 直连）
    Phone->>PC: [0x01][原始字节…] 分片 + SHA-256
    PC->>Phone: 校验通过 ACK
    PC->>PC: 重新编码 → SVG 渲染 → 回读自检
```

### 配对：二维码就是信令

WebRTC 需要交换 SDP，而 SDP 又长又啰嗦。这里做了两件事把它塞进二维码：

1. **精简 SDP**：只保留 `ice-ufrag / ice-pwd / fingerprint / setup / candidate` 等必需行，丢掉 TCP 候选与 relay 候选；
2. **deflate 压缩 + base64url**：常见的 DataChannel-only SDP 压缩后约 400–600 字节，二维码版本约 15–20，手机/电脑摄像头都能稳定识读。

配对码格式：

```
v1.z.<base64url(deflate-raw(JSON))>   # 支持压缩时
v1.p.<base64url(JSON)>                # 浏览器不支持 CompressionStream 时
```

因此**不需要任何信令服务器**：配对二维码由电脑显示，手机扫；应答码由手机显示，电脑扫（或粘贴）。整个过程没有第三方参与，也没有房间号可以被猜。

### 传输：二进制帧协议

| 方向 | 内容 | 说明 |
| --- | --- | --- |
| 控制 | `{"t":"hi","n":...}` / `meta` / `end` / `ok` / `err` | JSON 字符串，走 DataChannel 文本帧 |
| 数据 | `[0x01][payload…]` | 16 KiB 分片，带缓冲水位控制 |
| 校验 | 头部 meta 里的 `sha256` + 接收端回 `ok` | 长度、哈希双重校验 |

发送端只有收到 `ok` 才算成功；接收端只有长度与 SHA-256 都对上才会渲染。

### 渲染：SVG 而不是 Canvas

- 模块坐标是整数，配合 `shape-rendering="crispEdges"`，缩放不产生插值模糊；
- 同色连续模块合并成一条 `path` 指令，文件小、渲染快；
- 留 4 模块静默区 + 白色底板，保证各种扫码器都能读；
- 渲染完会**把结果再解码一次**（jsQR），和原始字节逐字节比对，通过后界面显示「矢量自检：字节一致 ✓」。

### 安全

- DataChannel 本身是 DTLS 加密的；
- 两端交换随机 nonce，派生 4 位 **SAS 校验码**并同时显示，用户可以肉眼比对；
- 配对码只通过屏幕（视觉信道）传递，不经过网络，因此不存在「信令服务器看光 SDP」的问题。

---

## 快速配对：Metered 房间码（推荐）

不用再"电脑出码 → 手机出应答码 → 电脑再扫"，**手机扫一次房间码即可连接**。

- 电脑打开 `pc.html?mode=metered`（或点首页的「房间码快速配对」）；
- 页面创建房间并显示二维码，内容只有 `phone.html#m=qrporter-xxxx`；
- 手机系统相机扫一次 → 自动加入房间 → DataChannel 建立；
- 数据仍走 P2P，打不通自动走 TURN（TURN 由 Metered 自动注入，无需手填）。

实现：`src/lib/metered.ts` 基于 `@metered-ca/realtime` 的 `MeteredPeer`——join 房间 →
presence 发现对方 → 非 polite 一方创建 DataChannel → 复用现有 `Porter` 二进制协议。

### 需要配置的 key

`src/lib/metered.ts` 里的 `DEFAULT_METERED_KEY` 是 publishable key（`pk_live_…`，本来就是公开的）。
建议：

1. 在 Dashboard → Realtime Messaging → API Keys 把 key 的频道限制为 `qrporter-*`；
2. 权限只勾必要项：`subscribe`、`publish`、`presence`、**`send`**（WebRTC 信令必须要 Send）；
3. 如果 key 被滥用，直接 Revoke 并替换 `DEFAULT_METERED_KEY`（也可用 `?rk=pk_...` 临时覆盖）。

### 和二维码信令模式的关系

原有"一问一答"模式完整保留：`pc.html`（不带 `?mode=metered`）仍是纯 P2P、零第三方依赖。
两种模式共用同一套数据通道协议与界面。

---

## 跨网络能用吗？

**能，但要看网络环境。** 同一 Wi-Fi 走局域网直连；不同网络要靠 NAT 打洞（STUN），
打洞失败时再用 TURN 中继兜底。

| 场景 | 能否直连 | 原因 |
| --- | --- | --- |
| 手机与电脑同一 Wi-Fi | 基本都能 | 局域网 host 候选直连，不经过任何服务器 |
| 不同家宽之间 | 多数可以 | 常见的锥形 NAT 能靠 STUN 打洞 |
| 手机蜂窝网络 / 运营商 CGNAT | 经常不行 | 多层对称 NAT，打洞基本失败 |
| 公司 / 校园网封 UDP | 基本不行 | 只有中继或 TCP/TLS 通道能过 |

### 需要跨网络时：配置 TURN 中继

TURN 服务器只转发**加密后的 DTLS 包**，看不到二维码内容；它解决的是"连不上"，不是"不安全"。

1. 电脑端展开「跨网络？配置 TURN 中继」；
2. 填入 TURN 地址、用户名、密码（Cloudflare Calls、Twilio、Metered 的免费额度，或自己 `coturn` 都行）；
3. 点「保存并重新生成配对码」——TURN 配置会随配对码一起下发，**手机端自动继承，不用再填**。

连接成功后，两端状态条会显示「**直连**」或「**中继**」，一眼就能看出实际走了哪条路径。
同一 Wi-Fi 使用可以留空，完全不经过中继，速度也更快。

自建 coturn 的最小示例（需要公网 IP，并放行 UDP 3478 与 relay 端口段）：

```bash
docker run -d --network host coturn/coturn \
  -n --lt-cred-mech --realm=example.com \
  --user=demo:demo-pass --external-ip=<公网IP> \
  --min-port=49160 --max-port=49200
```

> TURN 凭据会随配对码一起显示在屏幕上，建议使用服务商签发的短期凭据（带 TTL），或定期更换密码。

### 本地验证中继是否真的生效

仓库自带一个本地 TURN 服务器（`node-turn`）和强制走中继的诊断开关，可以在没有公网环境时验证整条中继链路：

```bash
pnpm turn:local   # 启动 TURN：127.0.0.1:3478，用户 demo / demo-pass

# 电脑端用这个地址打开（relayonly=1 表示强制只走中继）
# http://localhost:5173/pc.html?relayonly=1&turn=turn:127.0.0.1:3478&turnuser=demo&turnpass=demo-pass
# 手机端扫码时保留 relayonly=1 参数即可，TURN 配置会自动继承
```

也可以直接看端到端测试里的「强制中继」用例：它只保留 relay 候选，并断言两端实际路径都是 `relay`。

---

## TURN 凭据服务（可选 Node.js 后端）

前端是纯静态的；如果不想把 TURN 密码放在前端，可以用仓库自带的 `server/` 服务：
它在服务端用 Metered REST API 创建**带过期时间**的凭据，只把 ICE 配置下发给浏览器，密钥永远不离开服务器。

### 能力

- 调 `POST /api/v1/turn/credential` 创建凭据，`expiryInSeconds` 默认 `86400`（24 小时）
- 凭据落盘复用、启动即预创建（Metered 新凭据最长需 2 分钟才在全球生效）
- 到期前自动轮换（默认提前 12 小时），旧凭据保留到过期，避免会话中途断线
- `GET /api/usage` 返回每个凭据的请求数 + Metered 真实用量（GB）
- 频率限制、CORS 白名单、`USAGE_TOKEN` 保护用量接口

### 运行

```bash
cp server/.env.example server/.env   # 填 METERED_APP_NAME / METERED_SECRET_KEY
pnpm server                          # 默认 http://127.0.0.1:8787
```

| 环境变量 | 说明 |
| :--- | :--- |
| `METERED_APP_NAME` | Metered 应用名（Dashboard → Developers） |
| `METERED_SECRET_KEY` | 服务端密钥，**不要**提交到仓库 |
| `CREDENTIAL_TTL_SECONDS` | 凭据有效期，默认 `86400`（24 小时） |
| `ROTATE_BEFORE_SECONDS` | 提前轮换时间，默认 `43200`（12 小时） |
| `ALLOWED_ORIGINS` | 允许的前端来源，逗号分隔 |
| `USAGE_TOKEN` | `/api/usage` 令牌，留空则不校验 |
| `DATA_DIR` | 凭据与用量的落盘目录，默认 `.data/` |

### 接口

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| GET | `/api/ice-servers` | `{ iceServers, ttlSeconds, expiresAt, label }` |
| GET | `/api/usage` | `{ totals, credentials[] }`，含每凭据请求数与 `usageInGB` |
| GET | `/healthz` | 健康检查 |

### 前端如何接

电脑端打开 `pc.html?ice=https://your-server/api/ice-servers`，
页面会拉取 ICE 配置，并随配对码下发给手机（手机无需再配置）。

> 服务端不返回 `secretKey`，也不返回凭据级 `apiKey`，浏览器只拿得到 ICE 数组。
> 生产环境请给接口配 HTTPS，并把 `ALLOWED_ORIGINS` 收紧到你的站点域名。

---

## 技术栈

- **Vite 8 + TypeScript**，无框架，页面逻辑手写，产物约 70 KB（gzip）
- **jsQR** 解码（取 `binaryData`，保真原始字节）
- **qrcode-generator** 编码（Byte 模式，`stringToBytes` 按字节原样映射）
- **WebRTC DataChannel** 传输
- **Vitest** 单测 + **Playwright** 端到端测试（含真实两个页面的 WebRTC 直连，以及强制走 TURN 的中继用例）

---

## 本地开发

```bash
pnpm install
pnpm dev            # http://localhost:5173
pnpm typecheck      # tsc --noEmit
pnpm test           # 单元测试
pnpm exec playwright install chromium
pnpm e2e            # 端到端：直连 + 强制 TURN 中继两条链路，均校验字节
pnpm build          # 产物在 dist/
pnpm smoke:dist     # 生产构建冒烟：用 vite preview 起 dist 并验证配对码可用
pnpm turn:local     # 本地 TURN 服务器（127.0.0.1:3478，demo / demo-pass）
```

`localhost` 属于安全上下文，所以电脑摄像头在本机开发时可以直接用。

> 配对二维码在版本偏高时会自动降到 L 级纠错：模块更大、手机相机更容易识读。
> 真正渲染的二维码仍按界面选择的纠错等级（默认 M）编码。

---

## 部署到 GitHub Pages

仓库已经带好 `.github/workflows/deploy.yml`：

1. 推到 GitHub，默认分支设为 `main`；
2. 仓库 **Settings → Pages → Build and deployment → Source** 选 **GitHub Actions**；
3. 之后每次 push 都会自动跑测试、构建并发布。

构建使用相对路径（`base: './'`），因此放在 `https://<user>.github.io/<repo>/` 这样的子路径下也能正常工作。

---

## 使用说明

### 电脑端 `pc.html`

1. 打开页面，默认生成「一问一答」的**配对二维码**；点右下角「⚡ 房间码快速配对」可切到更省的 Metered 模式（扫一次即可）；
2. 用手机系统相机扫它，手机会自动打开手机端并显示**应答码**；
3. 电脑点「用摄像头扫描应答码」，或者让手机复制应答码后粘贴到输入框，点「连接」；
4. 连接成功后，电脑端会显示 4 位安全校验码；
5. 手机扫描目标二维码并发送，电脑端立刻以 SVG 重绘，可下载 SVG / PNG、复制 SVG 源码、全屏展示；
6. 「纠错等级」可在 L/M/Q/H 间切换重新编码；容量不够时会自动降级并提示。

### 手机端 `phone.html`

1. 从配对二维码打开时自动生成应答码；
2. 点「开启摄像头扫码」，对准目标二维码（也支持从相册选图）；
3. 识别后**每 4 秒自动发送一次**，不需要点任何按钮；内容没变化时自动跳过，不会刷屏；
4. 电脑端同步重绘，手机端显示「已送达 · 每 4 秒自动发送」。

> 发送间隔可用 `?interval=毫秒` 调整（最小 1000，例如 `?interval=2000` 表示每 2 秒）；
> 想立刻补发一次可以点「发送到电脑」。

---

## 已知限制

- **NAT 穿透**：同 Wi-Fi / 局域网最稳；跨网络取决于 NAT 类型，蜂窝网络常常失败。这类情况配置 TURN 中继即可（见上文「跨网络能用吗」），前端仍然留在 Pages。
- **TURN 需要额外账号**：TURN 服务器需自备（Metered 等），或使用仓库自带的 `server/` 服务签发短期凭据。
- **电脑端摄像头**：默认配对流程需要电脑摄像头扫描手机上的应答码；没有摄像头时可以复制粘贴应答码完成配对。
- **单张二维码容量**：最大 2953 字节（版本 40-L）。这也意味着手机能扫到的内容天然在这个范围内。
- **ECI / Shift-JIS**：重编码统一按 Byte 模式写入原始字节，字节不变，但原码里的 ECI 语义不会保留。
- **摄像头权限**：必须是 HTTPS 或 localhost；iOS Safari 需要在用户点击后才会请求摄像头。

---

## 目录结构

```
QR-CodePorter/
├─ index.html / pc.html / phone.html   # 三个静态入口
├─ src/
│  ├─ lib/
│  │  ├─ qr.ts        # 字节 → 矩阵 → SVG / PNG
│  │  ├─ scan.ts      # 摄像头与图片解码（jsQR）
│  │  ├─ signal.ts    # SDP → 配对码 → URL / 二维码
│  │  ├─ sdp.ts       # SDP 精简
│  │  ├─ rtc.ts       # PeerConnection 与 ICE 收集
│  │  ├─ porter.ts    # DataChannel 二进制协议、SAS、ACK
│  │  └─ ui.ts        # 少量 DOM 助手
│  ├─ pages/          # pc.ts / phone.ts
│  └─ styles.css
├─ tests/             # 编码往返、SDP 打包等单元测试
├─ e2e/               # Playwright 端到端
├─ server/            # 可选后端：Metered 凭据签发 + 用量统计
│  ├─ index.mjs       # HTTP 服务（/api/ice-servers、/api/usage、/healthz）
│  ├─ metered.mjs     # Metered REST API 客户端
│  ├─ credentials.mjs # 凭据创建 / 缓存 / 轮换
│  └─ usage.mjs       # 按凭据统计用量
├─ scripts/           # 本地 TURN、真实 TURN 验证、构建冒烟
└─ .github/workflows/deploy.yml
```

---

## 路线图

- [x] TURN 中继（含凭据签发服务，跨网络可用）
- [ ] WebSocket 中继降级方案（无需 TURN 账号）
- [ ] 多帧二维码（把 > 2953 字节的内容拆成动画序列）
- [ ] PWA 离线壳 + 扫码历史持久化
- [ ] 批量导入图片、导出 SVG 合集

## License

MIT
