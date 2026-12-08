# Local Agent Bridge

[English](README.md) | **中文**

> 让 Windows 上的 **Google Antigravity** 和 **OpenAI Codex** 像搭档一样直接协作。

在任意一端用自然语言提需求，它就会自动把任务交给另一端处理，直接复用你本机已登录的官方订阅。

## 🤝 能做什么

| 协作方向 | 常见用法 | 安全边界 |
| :--- | :--- | :--- |
| **Antigravity → Codex** | 提问、分析代码、出方案、审查代码/文档；内置 `sub-codex` 独立盲审；经你同意后可改代码并跑测试。 | 默认只读；改代码和跑测试必须经你明确授权，且默认先改独立副本。 |
| **Codex → Antigravity** | 提问、分析代码、设计方案、交叉审查；经你同意后同样可改代码或做针对性验证。 | 默认只读；自动拦截 `.env*`、私钥、凭据及项目目录外的文件访问；改代码和验证同样必须经你明确授权，且默认先改独立副本。 |

## 💬 使用样例

直接在对话框里像平时聊天一样提需求即可：

### 代码与测试

- 「让 Codex 排查一下当前项目的登录鉴权流程，看看有没有并发隐患并给个最小改动方案。」
- 「让 agy 给 `src/router.ts` 补上参数校验，再跑一遍对应的单元测试。」
- 「派 `sub-codex` 独立盲审一下我刚改完的这几个文件，重点看边界条件和回归风险。」

### 任务分工协作

- 「前端页面和交互在 agy 里做，后端接口改造和单元测试交给 Codex。」
- 「你先按方案把核心逻辑写完，再派 `sub-codex` 做一轮独立审查，有问题一起修。」
- 「先让 agy 评估一下 `src/router.ts` 的模块拆分，再把结论交给 Codex 落具体改动。」

### 非代码任务

- 「让 agy 审一下这份接口设计文档，看看有没有漏掉的异常场景。」
- 「把这份需求文档交给 Codex，帮我挑出逻辑矛盾或容易产生歧义的地方。」
- 「让 Codex 对比一下这两个技术选型方案的优缺点，整理一份决策建议。」
- 「让 agy 帮我润色一下这份版本更新说明，让普通用户更容易看懂。」

### 管理会话与控制面板

- 「帮我打开 Bridge 控制面板。」
- 「重置当前项目的 Codex 委派会话，重新开始一个干净的新对话。」
- 「这次让 Codex 用高推理强度做一次临时评审，不要影响当前项目的续聊记录。」

## ✨ 核心特点

- **同对话绑定续聊**：同一对话/项目下的多次委派自动绑定到同一个对方会话，追问时自动延续上下文（Git 项目还会附带最新改动摘要）；换话题可随时重置，也支持不影响绑定的单次临时提问。
- **直读本地项目**：只传递任务和相关路径，由对方按需直接读取本地文件，不用在委派时传入大量文件内容，更省上下文。
- **长任务后台防超时**：耗时的深度审查或代码实现会自动在后台分段执行，不易因客户端超时而中断或重复跑。
- **干净的上下文隔离**：不把一端私有的全局提示词或插件传给另一端；新开对话时仅按需告知项目规范文档路径（如 `AGENTS.md`、`GEMINI.md`），跨项目个人偏好可在面板单独维护。
- **零依赖开箱即用**：只需 Node.js `>= 22.14.0`，无需 `npm install`，两条命令即可完成体检与双端配置。
- **本地控制面板**：可视化查看双端完整委派记录、模型与上下文用量，随时切换默认模型、推理强度与管理会话绑定。

![本地控制面板 - 委派子对话](public/dashboard-transcripts.png)

## 🚀 快速开始

### 1. 准备工作

- **系统**：Windows 10 / 11
- **Node.js**：`22.14.0` 或更高版本
- **官方 CLI**：本机已安装并登录官方 **Codex CLI**（ChatGPT 登录）和/或 **Antigravity CLI（`agy`）**
- **Git（可选）**：安装后可在续聊时自动附带最新改动摘要，未安装不影响正常使用

### 2. 下载并安装

前往 [GitHub Releases](https://github.com/zx311/agent-bridge/releases/latest) 下载最新的 Windows 压缩包并解压。在解压目录打开 PowerShell，依次运行：

```powershell
node setup.mjs doctor
node setup.mjs init
```

看到检查通过后，**重新打开 Codex 和 Antigravity** 即可开始使用。

> 配置文件与会话数据保存在 `%LOCALAPPDATA%\LocalAgentBridge\config.local.json`。安装时会自动锁定当前 Node 22+ 路径，之后用 `nvm` 切换 Node 版本也不影响使用。

## 🖥️ 本地控制面板

首次发起协作时，Bridge 会自动给出一个本地控制面板链接，你也可以随时在对话里说「打开 Bridge 控制面板」。

| 功能页 | 你可以做什么 |
| :--- | :--- |
| **委派子对话** | 查看双端完整协作记录、使用的模型、推理强度和上下文用量。 |
| **配置设置** | 切换双端默认模型与推理强度、调整面板打开方式、编辑跨项目个人偏好。 |
| **会话绑定** | 查看各项目的续聊绑定，一键重置某个项目的对话上下文。 |
| **环境与版本** | 查看当前版本、检查更新、排查环境问题和清理残留锁。 |
| **运行日志** | 查看调用时间与状态（只记元数据，**不记录对话正文**）。 |

## 🔒 隐私与安全

- **仅本机运行**：桥接服务和控制面板只在本机 `127.0.0.1` 运行，不上传你的对话数据。
- **不碰你的密钥**：不读取、不透传 `OPENAI_API_KEY`、`GOOGLE_API_KEY` 等环境变量，也不拷贝账号凭据。
- **防越界、防泄密**：自动限制在当前项目目录内，并拦截 `.env*`、`.git`、私钥和凭据文件。
- **不存聊天正文**：本地日志和状态文件只保留时间、状态等元数据，不保存你的提问或回复内容。

## 🔄 更新、回滚与卸载

在控制面板的「设置 → 环境与版本」可直接检查新版本并复制升级命令。也可以在 PowerShell 中手动操作（执行更新或回滚前，请先退出 Codex、Antigravity 和独立控制面板）：

```powershell
$bridge = Join-Path $env:LOCALAPPDATA 'LocalAgentBridge\install\launcher.mjs'

# 查看当前版本 / 检查更新
node --experimental-strip-types $bridge setup version
node --experimental-strip-types $bridge setup update

# 安装更新（自动校验签名，完成后重新打开两端客户端）
node --experimental-strip-types $bridge setup update --apply

# 回滚到上一个版本
node --experimental-strip-types $bridge setup rollback

# 卸载双端集成
node --experimental-strip-types $bridge setup uninstall

# 手动打开控制面板
node --experimental-strip-types $bridge dashboard
```

## ❓ 常见问题

**1. 重开对话后，之前的控制面板页面显示断开了？**  
控制面板会随当前对话一起关闭。在新对话里说一句「打开 Bridge 控制面板」，或在 PowerShell 中手动启动即可：

```powershell
$bridge = Join-Path $env:LOCALAPPDATA 'LocalAgentBridge\install\launcher.mjs'
node --experimental-strip-types $bridge dashboard
```

（如果是从源码目录安装，直接在项目目录运行 `node dashboard.mjs` 即可。）

**2. 在 Windows 上让 Codex 改代码时提示沙箱或权限错误？**  
通常是项目文件夹的所有者不是当前登录用户。用管理员权限打开 PowerShell，把目录所有权归还给当前用户即可：

```powershell
icacls "<项目目录>" /setowner "<你的用户名>" /T /C
icacls "<项目目录>" /reset /T /C
```

**3. 想单独为 Codex `app-server` 配一个干净目录怎么做？**  
平时保持默认即可。如有需要，可在控制面板「配置设置」点击「配置独立目录并登录」，或运行 `node setup.mjs app-server` 按提示完成。

## 🛠️ 开发者与源码运行

从源码目录直接安装、打开面板或运行全量离线测试（纯本地模拟，**0 模型额度**）：

```powershell
node setup.mjs init
node dashboard.mjs
npm test
```

## 📄 开源协议

本项目基于 [MIT License](LICENSE) 开源。
