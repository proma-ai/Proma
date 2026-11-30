# AnySearch 内置 MCP 与 Skill：维护说明

Proma 的连接目录在 `apps/electron/src/renderer/components/agent-skills/integration-catalog.ts` 内置 AnySearch 远程 MCP 卡片。用户从「连接」选择它后，Proma 使用既有 MCP 安装与验证链路连接 `https://api.anysearch.com/mcp`；匿名使用不需 Python 或 API Key。该卡片请求启用，主进程先验证握手和工具发现，失败时保留待配置状态，不把卡片存在视为已连接。官方 MCP 提供 `search`、`get_sub_domains`、`batch_search`、`extract` 等核心工具；实际工具列表由服务端返回，不固定数量。

此目录另外提供默认 Skill：桌面安装包通过 `apps/electron/electron-builder.yml` 把 `default-skills/` 放入资源目录；启动时 `seedDefaultSkills()` 同步到用户默认目录，新旧工作区通过 `copyDefaultSkills()` 和 `upgradeDefaultSkillsInWorkspaces()` 获得该 Skill。Agent 可按 `SKILL.md` 调用随包分发的 REST 客户端，用于需要客户端直接控制搜索参数或用户已在环境中配置密钥的场景。当前 Skill 使用 `version: 1.0.3`；今后改动此目录时应递增 `SKILL.md` patch 版本，使既有工作区升级。

## 协议和配置

- 客户端只调用 `https://api.anysearch.com` 的 `POST /v1/search`、`GET /v1/domains`、`GET /v1/sub-domains` 和 `POST /v1/extract`，依赖 Python 3.10+ 标准库，无额外 Python 包。服务端能力目录会变化，垂直搜索先读实时目录，再按目录要求传 `tag`、`params`。
- 搜索传 `query` 与 `max_results`（1–10）；可选 `tag`、`params`、`zone`、`language`。批量搜索是客户端最多五路并发的独立搜索，保留顺序并逐项报告错误；没有虚构服务端批量 REST 接口。
- `ANYSEARCH_API_KEY` 不存在或为空时不传认证头，正常走匿名服务；配置后通过 `Authorization: Bearer` 发送。密钥不放在命令行参数、URL、测试快照或普通输出。客户端发送 `X-Anysearch-Client: proma-skill/1.0.3`。
- 原生 MCP 卡片当前只提供匿名连接；它不收集或保存 API Key。已有密钥的 REST 使用路径是本 Skill 的 `ANYSEARCH_API_KEY` 环境变量。若以后为 MCP 增加密钥配置，必须复用项目的系统 Keychain 流程，不能把密钥硬编码进本目录、公开 PR 或工作区普通文档。
- 固定调用官方 API，不跟随重定向。HTTP 错误、超时、非 JSON、非零业务 `code` 和主要响应结构损坏均作为失败返回。错误不回显远端原始正文。`extract` 拒绝非 HTTP(S)、内嵌凭据及明显本地/私有网络地址；搜索结果和提取正文始终视作不可信数据。

## 使用步骤

1. 打开工作区的「连接」，找到 AnySearch 并点击「连接 AnySearch」。等界面显示已连接并发现工具，再开启新的 Agent 对话。
2. 先用一个公开、非敏感的问题试普通搜索，再试一次公开网页提取。只有明确匹配领域时选垂直搜索；两个独立问题可用并行搜索。匿名连接不需要填密钥。
3. 连接失败时先核对网络和连接状态。工具报错或匿名额度用尽时，应如实反馈，不把失败当成没有搜索结果。REST Skill 是可选路径，不是 MCP 连接的前置条件。

## 验证与限制

在仓库根目录运行：

```bash
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s apps/electron/tests/anysearch -v
bun test apps/electron/src/renderer/components/agent-skills/integration-catalog.test.ts \
  apps/electron/src/main/lib/adapters/pi-mcp-tools.anysearch.test.ts
bun run typecheck
```

2026-11-30，在干净的 Linux 环境用锁定的 Bun 依赖重新验证：匿名 MCP 由 Proma 实际的 Pi 桥接层发现五个工具，并调用了普通搜索、领域目录、垂直搜索、并行搜索和网页提取；REST Skill 匿名搜索和网页提取也返回了有效结果。离线配置路径从 1.0.2 升级到 1.0.3 时保留禁用状态，保留更高版本。Electron 主进程、Agent runtime、preload 和 renderer 均完成源码构建；这不等同于运行本轮安装包。全量类型检查里的三条 Volcengine 历史渠道错误在未修改的上游主分支（`86d9dfb`）同样出现，本 PR 不改非 AnySearch 渠道代码。

可用普通公开查询手动调用 CLI 做匿名实测；若设置了凭证，先确认使用者自行授权该密钥的配额。还应使用 Proma 所用 MCP SDK 对官方端点完成匿名 handshake、`tools/list` 和 `tools/call`。2026-09-23 的无密钥预检覆盖通用搜索、`code.doc` 垂直目录及搜索、两路并行搜索、`example.com` 提取；响应均为 `code: 0`。相同 SDK 的匿名 MCP 预检发现上述四个工具，并实际调用通用搜索、`code.doc` 垂直搜索、两路批量搜索及 `example.com` Extract 成功。最初的开发版本通过 monorepo 类型检查及 Electron 构建；该结果不等同于合并上游后的检查。

此前另有一次未签名 macOS arm64 应用验证。安装包中 `default-skills/anysearch/SKILL.md` 和脚本与源码 SHA-256 一致；直接运行包内客户端，匿名搜索返回 `code: 0`。从该打包应用的正常「MCP/Skills」入口可见 AnySearch 内置 Skill 已启用；在「MCP」中点击「连接 AnySearch」后，页面显示「已连接」，本地配置记录为 `enabled: true`、无认证头、握手成功并发现四个工具。

用户配置现有模型后，macOS arm64 打包版的正常 Agent 对话已实际调用 MCP 普通、垂直、批量搜索和 Extract；无效子领域返回错误并被 Agent 正确报告。随包 REST Skill 的模型自主调用、真实 AnySearch Key、其他系统和全部故障状态仍需进一步验证。`code.doc` 仅适合真实软件包或框架；对任意产品名可能返回不相关文档。Pi 桥接的 AnySearch 搜索工具说明要求 Agent 核对相关性，并在不相关时改用普通搜索；客户端不会伪造来源。

AnySearch 的 Extract 面向公开网页正文；PDF、Office 与媒体文件不在此客户端的提取承诺范围。匿名请求可能限额，客户端保留明确错误供 Agent 说明。仓库默认 Skill 中已有其他 Python 脚本，但用户系统若无 Python 3.10+，本 Skill 应明确提示运行条件，不能悄悄下载解释器或使用不明脚本。
