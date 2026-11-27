<div align="center">

# Lightroom Classic Agent · Creative Studio OS

**面向 Adobe Lightroom Classic 15.0 的生产级本机 MCP 服务器 —— 80 个工具、9 个 15.0 原生 Lua 扩展端点、XMP/`.acr` 伴随保护、单写者守护进程与物理 DRC。**

[![MCP](https://img.shields.io/badge/Protocol-MCP-1f6feb?style=flat-square)](https://modelcontextprotocol.io/)
[![Release](https://img.shields.io/badge/Release-v0.2.0-2da44e?style=flat-square)](https://github.com/Nolanlaw/lightroom-classic-agent/releases/tag/v0.2.0)
[![Host](https://img.shields.io/badge/Lightroom%20Classic-15.0-31a8ff?style=flat-square)](https://www.adobe.com/products/photoshop-lightroom-classic.html)
[![Live E2E](https://img.shields.io/badge/实机重开%2B导出DRC-16%2F16%20全绿-2da44e?style=flat-square)](#实机基准与验证结果)
[![License](https://img.shields.io/badge/License-All%20Rights%20Reserved-6e7781?style=flat-square)](LICENSE)

[English](README.md) · **简体中文** · [更新日志](CHANGELOG.md) · [Agent Skill](SKILL.md)

---

**Creative Studio OS 三仓套件：**
[Photoshop Agent](https://github.com/Nolanlaw/photoshop-agent) ·
[**Lightroom Classic Agent**](https://github.com/Nolanlaw/lightroom-classic-agent) ·
[DaVinci Resolve Agent](https://github.com/Nolanlaw/davinci-resolve-agent)

</div>

---

## 为什么选择 Lightroom Classic Agent？

普通 Lightroom 桥接仅提供基础目录/滑块调用，往往缺失 15.0 新增 AI 能力、在 Windows 易发生端口命名管道冲突、改写 XMP 时容易丢失二进制 `.acr` 蒙版伴随文件，且不对导出成片做像素与 ICC 核验。**Lightroom Classic Agent** 在固定版 `@mskalski/lightroom-mcp@0.27.0` 之上构建了完整生产工程闭环：

| 对比维度 | 普通社区 Lightroom 桥接 | Lightroom Classic Agent (`v0.2.0`) |
| :--- | :--- | :--- |
| **Lightroom 15.0 原生能力** | 缺失 15.0 AI 工具与增量目录索引 | **9 个原生 Lua 15.0 扩展端点**（`HandlerCreative15.lua`）：AI 去反光（自动 `goToRemove()`）、除路人、点颜色色板、镜头模糊、蒙版布尔代数、增量索引、TTL 观察者 + **SHA-256 精确安装与一键回滚** |
| **XMP 与 `.acr` 安全** | 容易破坏命名空间或遗失 `.acr` | **`lightroom_xmp_sidecar`** 与 **`lightroom_hdr_and_profiles`** 仅写新副本，保留命名空间、HDR10-PQ 契约与 `.acr` 精确哈希 |
| **导出成片质检** | 仅看 `export_photos` 返回值 | **`lightroom_verify_deliverable`** 核验真实导出图像尺寸、8/16-bit 位深、DPI、ICC SHA-256 与 100% ROI 裁切 |
| **多端端口隔离** | 默认 `58763/58764` 同机冲突 | **支持独立端口与隔离 `APPDATA` 状态目录**（`LIGHTROOM_MCP_REQUEST_PORT` / `RESPONSE_PORT`） |
| **目录与插件安全** | 强杀进程触发插件被自动禁用 | **交替 `CloseMainWindow` 优雅退出 + 等待 `.lrcat.lock` 释放**，零源 RAW/插件污染 |

---

## 系统架构

```mermaid
flowchart LR
  Client["AI 客户端<br/>Claude / Cursor / Codex / Antigravity"] -->|"MCP stdio（80 工具）"| Facade["lightroom-mcp-local.mjs<br/>72 上游 + 8 受保护本地配方"]
  Facade -->|"回环 TCP + 令牌认证"| Plugin["LightroomMCP.lrplugin<br/>+ HandlerCreative15.lua（9 项 15.0 端点）"]
  Facade -->|"幂等账本 / VRAM"| Daemon["单写者守护进程<br/>SQLite WAL · 文件守卫"]
  Plugin -->|"LrCatalog / LrDevelopController"| Host["Adobe Lightroom Classic 15.0"]
  Host -->|"关闭重开 Catalog + 真机导出"| DRC["物理 DRC 引擎 (verify_engine.py)<br/>ICC SHA-256 · DPI · 位深 · 100% ROI"]
```

---

## 视觉演示区（公开前预留）

> 当前仓库为 **Private 私有状态**，公开前可在此放入 2–3 组实拍对比图或操作录屏：
> - `docs/media/demo-triage-culling.png` —— 连拍智能选片（YuNet 睁闭眼 / 清晰度排序）
> - `docs/media/demo-lrc15-reflection-masks.gif` —— Lightroom 15.0 去反光与 AI 蒙版布尔运算
> - `docs/media/demo-export-drc.png` —— 真实 `.cr2` 导入 → 目录重开 → 4272×2848 JPEG 导出与 ICC/DPI 物理核验回执

---

## 能力矩阵（80 MCP 工具 + 9 个 15.0 Lua 扩展）

| 层级 | 数量 | 核心能力 |
| :--- | :---: | :--- |
| **受保护本地配方（`lightroom-recipes.mjs`）** | **8** | `lightroom_xmp_sidecar`、`lightroom_verify_deliverable`、`lightroom_daemon_control`、`lightroom_photo_triage`、`lightroom_batch_sync`、`lightroom_merge_photo_series`、`lightroom_hdr_and_profiles`、`lightroom_watch_and_print_handoff` |
| **上游 Lightroom Classic MCP（`0.27.0`）** | **72** | 目录检索/元数据/预览/查重、收藏夹与关键字、显影滑块/预设/快照/降噪、镜头模糊、AI/渐变/画笔/范围蒙版、点颜色、污点、虚拟副本、导入与导出 |
| **Lightroom 15.0 原生 Lua 扩展（`HandlerCreative15.lua`）** | **9** | `ai_reflection_removal`（自动 `goToRemove()`）、`ai_distracting_people`、`point_color_swatches`、`lens_blur_bokeh`、`mask_boolean_ops`、`removal_variation`、`edit_in_photoshop`、`export_catalog_delta_index`、`register_change_observers` |

---

## 1 分钟快速上手

### 环境要求
- **Windows 10/11 (x64)** + **Adobe Lightroom Classic 15.0**
- **Node.js 22+**（实测 Node.js 24）与 **Python 3.12**

### 1. 安装依赖与插件
```powershell
npm ci --ignore-scripts
python -m pip install -r requirements.txt

# 安装上游 Lightroom 插件并生成本地配置
node node_modules/@mskalski/lightroom-mcp/dist/index.js install-plugin
node scripts/setup-local.mjs --configure

# （可选）先退出 Lightroom，再安装带 SHA-256 校验的 15.0 原生 Lua 扩展
$plugin = Join-Path $env:APPDATA 'Adobe\Lightroom\Modules\LightroomMCP.lrplugin'
node scripts/lightroom-plugin-ext/install-ext.mjs --dry-run --plugin-dir $plugin --allow-external
node scripts/lightroom-plugin-ext/install-ext.mjs --install --plugin-dir $plugin --allow-external
# 随时一键精确回滚：
# node scripts/lightroom-plugin-ext/install-ext.mjs --rollback --plugin-dir $plugin --allow-external
```

### 2. 配置 MCP 客户端

<details open>
<summary><b>Claude Desktop / Cursor / Antigravity（参考 <code>mcp.config.example.json</code>）</b></summary>

将 `${CREATIVE_AGENT_ROOT}`、`${NODE_BIN}`、`${PYTHON_BIN}` 替换为本机绝对路径：

```json
{
  "mcpServers": {
    "creative_lightroom": {
      "command": "${NODE_BIN}",
      "args": ["${CREATIVE_AGENT_ROOT}/scripts/lightroom-mcp-local.mjs"],
      "cwd": "${CREATIVE_AGENT_ROOT}",
      "env": {
        "LIGHTROOM_MCP_TOOLSETS": "all",
        "PYTHON_BIN": "${PYTHON_BIN}"
      }
    }
  }
}
```
</details>

<details>
<summary><b>Codex CLI（参考 <code>codex.config.example.toml</code>）</b></summary>

复制 [codex.config.example.toml](codex.config.example.toml) 到 `~/.codex/config.toml` 并替换路径占位符。
</details>

### 环境变量

| 变量名 | 必填 | 默认值 | 说明 |
| :--- | :---: | :--- | :--- |
| `LIGHTROOM_MCP_TOOLSETS` | 否 | `all` | 传递给上游 Lightroom 桥接的工具集范围 |
| `PYTHON_BIN` | 否 | 系统 Python 3.12 | XMP、HDR、选片、融合与物理 DRC 使用的 Python |
| `LIGHTROOM_MCP_REQUEST_PORT` | 否 | `58763` | 自定义回环请求端口（防止同机多客户端端口冲突） |
| `LIGHTROOM_MCP_RESPONSE_PORT` | 否 | `58764` | 自定义回环响应端口 |
| `LIGHTROOM_MCP_SKIP_UPSTREAM` | 否 | _(未设置)_ | 设为 `1` 时仅暴露 8 个可离线本地配方 |

---

## 实机基准与验证结果

在 **Windows x64 + Adobe Lightroom Classic `15.0`** 上使用真实 Canon EOS 450D `.cr2` RAW 与独立端口 `58973/58974` 隔离目录实测：

| 验证套件 | 覆盖范围 | 实测数据 |
| :--- | :--- | :--- |
| **隔离真机重开 + 导出 DRC E2E** | 空目录导入 `.cr2` → 5 项 15.0 Lua 扩展（含 `goToRemove()` 去反光读回）→ 完整关闭重开 Catalog → XMP 补丁 → HDR10-PQ 契约 → 真机 `export_photos` 4272×2848 JPEG → Layer 3 物理 DRC | **16 / 16 全绿** · `sRGB IEC61966-2.1`、`240 DPI`、`violations=[]` · 原 RAW 与插件 SHA-256 精确还原 · `disabledPluginPaths` 为空 · 零残留进程 |
| **MCP Stdio 表面基准** | 80 工具（全量）/ 8 工具（仅本地） | 全量：初始化 `822 ms`、列举 `11.2 ms` · 本地：初始化 `348 ms`、列举 `2.59 ms` |
| **自动化单测与蜕变测试** | XMP/`.acr` 往返不变性、HDR 契约门禁、Lua 安装器 SHA-256 回滚、选片与 16-bit TIFF 融合 | **100% 通过**（归属全仓 81/81 回归 + 5/5 混沌套件） |

---

## 安全守则与客观边界

- **严禁强杀正在加载插件的 Lightroom 进程**：强制结束可能导致 Lightroom 自动将该插件写入 `AgSdkPluginLoader_disabledPluginPaths`，应始终优雅关闭并等待 `.lrcat.lock` 释放。
- **源 RAW 与 `.acr` 永不原地覆写**：Sidecar 修改只生成新副本并核验原文件哈希；多版本调色使用虚拟副本。
- **诚实的 SDK 边界**：
  - Lightroom 15.0 SDK 未公开 `toggleHdrEditMode` / `isHdrEditMode`（S2 真机实证），已走显式 XMP + `set_develop_settings` 交接路径。
  - 物理相机联机拍摄（Tether）与实体画册/打印硬件保留为监控摄入清单与出血几何交接计划。

---

## 运行测试

```powershell
# 离线回归（不启动 Lightroom）
node --test tests/test_core_kernel.mjs tests/test_creative_host_daemon.mjs tests/test_lightroom_mcp_local.mjs tests/test_phase2_pro_expansion.mjs tests/test_phase3_tail_and_pipelines.mjs
python -m unittest tests/test_photo_triage.py tests/test_phase3_tail_and_pipelines.py

# 隔离端口真机全量 E2E
$env:PHASE4_LIGHTROOM_FIXTURE = 'C:\path\to\sample.cr2'
node scripts/spikes/live-e2e-lightroom.mjs --dry-run
node scripts/spikes/live-e2e-lightroom.mjs --out-dir ./runs/live-lrc --request-port 58973 --response-port 58974
```

---

## 第三方声明与版权许可

- 上游第三方开源组件（MIT）详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 `licenses/`。
- 本私有仓库自研代码当前保留全部权利（**All Rights Reserved**），详见 [LICENSE](LICENSE)。
