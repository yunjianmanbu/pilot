# Pilot

[English](README.md) | **中文**

[![CI](https://github.com/yunjianmanbu/pilot/actions/workflows/ci.yml/badge.svg)](https://github.com/yunjianmanbu/pilot/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/yunjianmanbu/pilot?color=blue)](https://github.com/yunjianmanbu/pilot/releases)
[![Discussions](https://img.shields.io/badge/discussions-open-2ea44f.svg)](https://github.com/yunjianmanbu/pilot/discussions)

**官网与下载：** <https://pilot.medpilot.cc/zh.html#download> —— 截图、演示视频与各平台安装包。

> 安装包目前还没有代码签名证书。浏览器可能提示「不常下载」并拦截一次，点「保留」；Windows 运行安装包会显示「Windows 已保护你的电脑」，点「更多信息」→「仍要运行」；macOS 右键（或 Control+单击）选「打开」再点一次「打开」。安装过程不弹 UAC，Pilot 装在当前用户目录。若杀毒软件直接删了安装包，那是未签名程序的常见误报，可用同版本 `latest.json` 里的 SHA-256 校验。逐步放行步骤（Edge / Chrome 保留下载、SmartScreen「更多信息 → 仍要运行」、杀毒软件隔离后恢复、升级时再次提示）见 [Windows 未签名安装包操作文档](docs/windows-unsigned-install.md)。

**更新记录：** [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md) —— 每个版本改了什么，最新的在最上面。

Pilot 是一个**本地优先**、可自我学习迭代的桌面编程智能体。它把你机器上的一个文件夹当作执行环境：
阅读文件、搜索代码、运行命令、修改文件、维护计划，并在真实运行之后复盘，把经验写进项目记忆、
把稳定的行为提炼成可回滚的行为画像。

界面由 Electron + React 构建，**无需注册、无需登录、无云端数据库**。填入 DeepSeek API Key
（或任意兼容 OpenAI 的端点）即可开始工作。

![Pilot 动起来：一个文件夹就是工作区，每处改动都要过审，同一个智能体在手机上应答](docs/social/zh/demo.gif)

| 变更审阅，可逐文件撤销 | 问答要答清楚，改动要跑验证 | 每次任务前的回退点 |
| --- | --- | --- |
| ![变更审阅](docs/screenshots/zh/change-review.png) | ![问答与改动](docs/screenshots/zh/answer-changes.png) | ![回退点](docs/screenshots/zh/checkpoint-dialog.png) |

| 上下文预算按模型窗口收敛 | 在手机上驱动同一个智能体 | 待办转成的定时任务 |
| --- | --- | --- |
| ![上下文预算](docs/screenshots/zh/context-budget.png) | ![手机连接](docs/screenshots/zh/mobile-link.png) | ![定时任务](docs/screenshots/zh/scheduled-tasks.png) |

更多产品截图与演示视频：<https://pilot.medpilot.cc/zh.html>

## 一个文件夹，一个循环

![一个文件夹、一个循环、三个入口](docs/diagrams/zh/architecture.png)

渲染进程从不直接碰你的文件：对话、计划与 diff 审阅只经 IPC 读状态，真正执行的是主进程里的
智能体循环。手机端（Pilot Link）与 `pilot serve` 是同一个循环的两个额外入口，不是两个各自独立的智能体。

## 功能

- **本地工作区智能体**：读取 / 搜索 / 预览文件，精确 patch，执行白名单命令，统一 diff 与变更确认。
- **完整 Agent Loop**：模型 → 工具调用 → 工具结果 → 模型，支持多步任务、取消、步数与 token 预算，
  预算按所选模型的真实上下文窗口自动收敛（默认 200 步 / 1,000,000 token）。
- **交付契约式执行策略**：系统提示词区分「问答」和「改动」两种完成标准。改动类请求必须给出结果、
  实际运行的验证、使用方式和未验证项；没有成功运行验证命令就按「未验证」处理，而不是当作完成。
  只读工具调用最多 4 个并行，写入与命令始终串行。
- **三种执行模式**：全部自动（默认）、只读自动（写入与命令询问）、逐条审批。三者都保留工作区路径牢笼、
  受保护路径与拒绝规则；允许 / 询问 / 拒绝规则可按工具写，例如 `Bash(npm test:*)`、`Edit(src/**)`。
- **OS 沙箱与回退点**：Linux bubblewrap、macOS Seatbelt（WSL2 内为 bubblewrap）。工作区可写、
  其余文件系统只读、可断网；每次任务前自动快照，可分别回退文件、对话或两者。
- **变更审阅**：按会话汇总智能体写入的文件，与会话最早的保留快照做统一 diff，支持逐文件撤销。
- **会话 / 队列 / 待办 / 定时互通**：执行中可继续输入并选择排队或插入下一步；排队项可转待办，
  待办可转定时任务（一次 / 间隔 / 每天）。定时任务同样走队列、审批与工作区边界。
- **记忆与自我进化**：每工作区独立记忆；工具连续报错时运行内反思，运行结束后由独立模型复盘；
  行为画像是版本化的（draft / active / retired），需要证据、独立评审与实测基准才能启用。
  稳定的工作区画像可提升为全局候选，但只有你能启用。
- **源码级进化（实验室）**：开发版（Pilot Dev）安装包自带源码，首次使用时复制到 `userData/self-src` 并注册为普通工作区；
  产品化版不带源码，需要时从官方仓库同步到 `userData/self-src`。Pilot 可以改自己的代码、跑门禁并构建独立运行的实验版；
  构建或启动实验版始终需要你确认，即使当前是「全部自动」。
- **工作区扩展**：`.pilot/skills/<name>/SKILL.md` 存可复用流程（**用户级**技能在 `~/.pilot/skills`，
  官方技能库只在那里装一份，所有工作区共用；同名时工作区胜），`.pilot/hooks.json` 配
  `pre_tool` / `post_edit` / `stop`，`PILOT.md` / `AGENTS.md` 提供项目指令；插件与应用以子进程方式
  在显式授权下补充新动作。它们都不能放宽权限、审批或工作区边界。
- **模块自检**：按工作区顶层目录只读扫描（超大文件、TODO 积压、调试输出、缺测试、硬编码绝对路径、
  疑似凭据、重复文件、缺验证脚本），给出文件与行号证据。扫描绝不改文件；勾选后的条目会变成一个
  普通会话的首条指令。内视、自主优化和反思也都在 **进化** 的页签里，侧栏只有一个入口。
- **服务器模式**：`pilot serve` 启动 HTTP + WebSocket 控制台。电脑浏览器打开就是与 Electron 窗口
  同一份渲染构建（同样的界面与功能），手机「添加到主屏幕」得到的是更轻的手机面板。
- **手机连接**：扫码配对（自建盲中继跨网络，或局域网直连），在手机上查看会话、观察执行过程、
  审批工具调用、管理队列、停止运行。手机与电脑端到端加密，中继只转发密文。
- **安全边界**：realpath 工作区牢笼、拒绝符号链接写入、命令以 argv 执行（`shell: false`）、
  IPC 来源校验、沙箱渲染进程、外链拦截、凭据脱敏、API Key 经 Electron `safeStorage` 加密保存。

## 快速开始

环境要求：Node.js 22.12+、pnpm 11+。

```bash
pnpm install
pnpm dev
```

启动后：

1. 点左上角 **选择工作区**，选一个本地项目文件夹。
2. 打开 **设置**，填入 DeepSeek API Key（默认 Base URL `https://api.deepseek.com`，
   默认模型 `deepseek-flash`；模型列表里也可选 `deepseek-v4-pro`）。第一次用：到
   <https://platform.deepseek.com> 注册登录，在「API keys」页面创建一把新 Key（只显示一次，
   先复制存好）再粘回来。
3. 点 **测试连接** 确认可用，保存。
4. 描述任务即可，例如：
   - `先梳理一下这个项目的结构、技术栈和启动方式`
   - `运行项目测试，定位并修复失败项`
   - `为这个项目添加一个实用的新功能，先给出计划再实施`

也可以用环境变量：

| 变量 | 作用 |
| --- | --- |
| `PILOT_API_KEY` | 首次启动时作为 API Key |
| `PILOT_BASE_URL` | 覆盖默认 Base URL |
| `PILOT_MODEL` | 覆盖默认模型 |
| `PILOT_USER_DATA_DIR` | 覆盖 Electron userData 目录（多实例 / 测试） |

## 手机连接

Pilot 自带手机 PWA，可用自建中继跨网络连接，也可在同一局域网直连：

1. 点顶栏 **手机图标**，开启连接并 **生成二维码**。
2. 用手机相机扫码。配置了自建中继就走中继，否则回退到电脑的局域网地址。
3. **扫描本身不会配对**：电脑会弹出「手机请求连接这台电脑」，显示手机名称、平台、来源和剩余秒数，
   点 **允许连接** 后手机才拿到凭证。
4. 允许之后可以查看会话、继续对话、观察执行过程、审批工具、管理队列、停止任务。

配对使用 ECDH P-256 + HKDF-SHA256 + AES-256-GCM 端到端加密，中继只转发密文。二维码 5 分钟有效，
确认等待 60 秒，配对成功后连续 7 天未连接自动失效。手机端源码在 `companion/`，由主进程作为静态资源
提供，打包时一起进入 `app.asar`。

**跨网络需要中继。** 官方开放一条共享中继 `wss://pilot.medpilot.cc/connector` 供试用：它只按房间
转发端到端加密的密文帧，不保存会话、拿不到 API Key；但它与官网共用一台服务器、资源有限，
**不承诺稳定性**，可能随时限速、断开或停止，且禁止用于任何违法违规用途。长期可靠使用请自建连接器：
<https://github.com/yunjianmanbu/pilot-connector>。

## 服务器模式

一条命令安装（装好后直接运行 `pilot` 即启动服务，等同 `pilot serve`）：

```bash
curl -fsSL https://download.medpilot.cc/pilot/cli/install.sh | bash   # Linux / macOS
# Windows PowerShell: irm https://download.medpilot.cc/pilot/cli/install.ps1 | iex
```

从源码：`node pilot/scripts/install-cli.mjs`（按需构建 server 与 web 并 `npm link`）。

```bash
pilot --port 8080 --workspace /srv/app --public-url https://pilot.example.com/
```

在浏览器打开终端打印的地址即进入完整控制台（会话、对话、审批、文件、设置、余额）。本机浏览器拿到的
是**与 Electron 窗口同一份渲染构建**（`out/web`，通过 `/bridge` WebSocket 接到主进程 IPC 表）。
`/pwa/` 既是手机面板，也是远端浏览器的身份接入页（主机用户 / 客户机用户，带审批与数据隔离），
手机打开带 `#p=` 的配对链接一定会落到那里。端口被占用会直接
报错退出，`--host 127.0.0.1` 可只允许本机反向代理访问。模型密钥不在这里填，用环境变量或终端命令
（`apikey sk-xxx` / `apikey clear`）配置。

不同宿主能做什么由启动方声明：没有桌面会话就没有截图类工具；应用内更新可用但要重启服务；
个人版本需要安装包自带的官方源码。

### 桌面客户端的网页服务

桌面端也能起同一个服务：设置 → 网页服务，打开开关并填端口（默认 46,831），保存后浏览器访问
`http://<本机 IP>:<端口>/` 就是当前窗口这套界面——同一个 `CompanionServer`、同一个 `/bridge`、
同一份 `out/web` 构建，会话、审批、设置、余额都跟窗口里一致。关掉开关即停止监听；端口被占用时
错误会显示在设置页，不会静默换端口。

这里托管的静态文件来自 `out/web`，所以 `pnpm build` 会同时构建它（`build:all` 与各 `package:*`
本来就含这一步）；只跑 `electron-vite build` 时 `out/web` 会停留在上一次的内容，改了渲染层却不
重建，浏览器里看到的就是旧界面。

手机连接开关与它共用同一个实例：任一开关打开就监听，端口以网页服务的设置为准。

## CLI

`bin/pilot.js` 是构建后服务端的入口（`out/server/main.js`）：

```bash
pnpm build:all        # typecheck + electron-vite build + server build + browser build
npm pack              # 生成 pilot-agent-<version>.tgz（会先跑 prepack）
```

脚本、cron、CI 用 `pilot run`：给一句任务，进程退出，退出码就是结果（`0` 完成 / `1` 失败 /
`2` 用法或配置错误 / `3` 未完成 / `4` 超时）。

```bash
PILOT_API_KEY=sk-xxx pilot run "把测试跑一遍，失败就修" \
  --workspace /srv/app --approval acceptEdits --max-steps 30 --timeout 900 --json
```

它走与桌面窗口、服务器控制台同一条组装路径（同一套沙箱、检查点、审批策略与审计）；`PILOT_API_KEY`
的值经 safeStorage 加密后才写入数据目录，明文不进磁盘也不进日志。

## 目录

```text
src/
├─ main/        Electron 主进程：窗口、IPC、存储、工作区、回退点、变更、沙箱、定时、
│               更新、模块自检、个人版本、插件、手机中继（配对 + 端到端加密）
│  └─ agent/    模型/工具循环、运行调度、工具、子智能体、提示词、检查
├─ preload/     context bridge
├─ renderer/    React 界面（会话侧栏、对话、面板、设置、主题体系）
├─ server/      无界面 HTTP/WS 服务（浏览器里跑桌面界面）
├─ core/        共享运行时部件
└─ shared/      两端共用的类型、能力声明、媒体处理
companion/      中继连接、手机面板与远端浏览器的身份接入页（/pwa/）
bin/pilot.js    CLI 入口
tests/          vitest 套件（Agent 循环、工作区牢笼、审批、主题等）
```

## 三条版本线：开发版 / 产品版 / 开源版

同一个代码库出三种版本号。开发版自己一账、独立自增；产品版直接取「刚测过的那一版」开发版；只有开源版仍按 minor 位落后产品版：

| 版本线 | 谁在用 | 版本号 | 渠道 |
| --- | --- | --- | --- |
| **开发版**（Pilot Dev） | 本机自测，与产品版同机并存 | 独立计数器末位 **+1**，并带出包时间戳：`1.10.10-dev.202612031642` | 只在 `pilot/release-dev*`，不进官网、不进 Release、不参与在线更新 |
| **产品版**（Pilot） | 普通用户 | 取开发版号去掉 `-dev.<时间戳>`：`1.10.10` | [官网下载](https://pilot.medpilot.cc/#download)与 GitHub / Gitee Release 上的安装包 |
| **开源版** | 读源码、自己构建的人 | 产品 minor **减 2**、patch 跟随产品版：`1.8.10` | GitHub / Gitee 上的源码（本仓 `package.json` 的 `version`） |

规则只有三条：

1. **开发版独立自增**。计数器是 `dev-version.json` 的 `lastDev`（与 `package.json` 同级），每次出包取它末位 +1，**出包成功后才写回**（打包失败不占号）。`1.10.9` 之后就是 `1.10.10`，不会因为产品版号变动而跳号，也不会被产品版追上。
2. **产品版就是刚测过的那一版**。发版时 `node pilot/scripts/promote-dev-version.mjs --from-dev` 把 `lastDev` 去掉 `-dev.<时间戳>` 写进 `package.json`，于是「测的是哪一版」和「发的是哪一版」是同一个号，不需要人工对齐两条线。
3. **开源版仍落后产品版两个大版本**（minor − 2），patch 跟随产品版。开源仓能读到的是产品**两个 minor 之前**的源码与能力，想要最新能力就用官网安装包。

这里的「大版本 / 迭代版本」指**产品的一代功能**，都落在版本号的中间那位（minor），主版本位（major）始终保持 `1`，不是 semver 里那种 `2.0.0` 式的大版本跳跃。所以同一个提交在三条例线上的号是：

| 同一份代码 | 版本号 | 读法 |
| --- | --- | --- |
| 开发版 | `1.10.10-dev.202612031642` | 计数器自增，与产品版号无算式关系 |
| 产品版 | `1.10.10` | 开发版号去掉 `-dev.<时间戳>` |
| 开源版 | `1.8.10` | minor = 8 = 产品 10 − **2**（落后产品版两个大版本） |

也就是「产品版 = 刚测过的开发版」；只有开源版这一条还靠减 2 反推。

判据写成代码而不是只写在文档里：开发版计数器与取号在 `scripts/lib/open-source-version.mjs`（主仓里是 `pilot/scripts/lib/`）的 `DEV_VERSION_FILE_NAME`、`nextDevVersion`、`productVersionFromDev`，计数器读写单独在 `dev-version-counter.mjs`（出包、取号、校验三处共用一份实现）；开源落差在 `MIN_MINOR_GAP_BY_REPO`（桌面端 2，手机端与中继器为 0——它们的源码就是产品，不设落差）。拆仓、推送 GitHub / Gitee、发 Release 三处都按这份判定，开源版不足两个 minor 会直接失败，而不是悄悄发出去；已经公开过的历史版本（`EXEMPT_OPEN_VERSIONS`）不追溯。

`dev-version.json` **要跟 `package.json` 一起提交**：它是「下一个开发版号从哪里来」的唯一依据，不入库时新克隆只能退回旧公式（产品 minor + 2）兜底，会跳号。

## 开发

```bash
pnpm install
pnpm typecheck
pnpm test        # 主题检查 + vitest
pnpm build
```

三条都必须通过，`pnpm build` 会再跑一次 typecheck。打包：

```bash
pnpm package:win     # 另有 package:mac / package:linux / package:dir
```

改 Pilot 自身源码时的约定和门禁见 [`SELF.md`](SELF.md)。

## 反馈

- 问题报告 / 功能建议：<https://github.com/yunjianmanbu/pilot/issues>（带模板）
- 用法讨论或先问一句：<https://github.com/yunjianmanbu/pilot/discussions>
- Windows 安装包被拦、杀毒软件报误报：见 [Windows 未签名安装包操作文档](docs/windows-unsigned-install.md)

## 安全

漏洞请私下报告，见 [`SECURITY.md`](SECURITY.md)；安全问题不要开公开 issue。

## 许可

[Apache License 2.0](LICENSE)，版权归 2026 rigongyizu。你需要保留版权声明与 [`NOTICE`](NOTICE)
文件，并在修改过的文件里注明改动。

- 个人或公司内部自由使用、修改、部署（含自建中继）；
- 可以集成进你自己的产品，或基于它做闭源二次开发，Apache-2.0 不要求你开源自己的改动；
- 第 3 条给出明确的专利授权（就本项目发起专利诉讼则授权终止），第 6 条把「Pilot」名称与 Logo
  排除在授权之外，修改版不得暗示官方背书。

第三方组件（Electron、Chromium、React、@noble 等）的许可见 [`NOTICE`](NOTICE)，
安装包内随包分发完整许可文本。
