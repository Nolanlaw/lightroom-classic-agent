# Lightroom Classic Agent v0.2.0

面向 **Adobe Lightroom Classic 15.0** 的专业级本机 MCP 代理与 **Creative Studio OS** 核心工作流。集成固定版 [`lightroom-mcp@0.27.0`](https://github.com/Automaat/lightroom-mcp/tree/v0.27.0)（72 工具）+ **8 个受保护本地配方工具**（共 **80 工具**）、**Lightroom 15.0 原生 Lua 扩展（9 个新端点）**、单写者主机守护进程与三层物理 DRC 验收。

## 实机验收结果（Adobe Lightroom Classic 15.0）

- **隔离真机全量重开 E2E（`scripts/spikes/live-e2e-lightroom.mjs`）**：在独立端口与全新隔离 `.lrcat` 目录上实测真实 Canon EOS 450D `.cr2` RAW，全链路跑通：
  1. 空目录校验与 RAW 导入、完整显影参数读回
  2. 5 项 Lightroom 15.0 Lua 扩展实机执行：`ai_reflection_removal`（`goToRemove()` 后读回 `isSupported=true, enabled=true, amount=100`）、`point_color_swatches`、`lens_blur_bokeh`、`export_catalog_delta_index`、`register_change_observers` 与反注册
  3. 完整关闭 Lightroom 并重开 Catalog 核验 `count=1` 与原照片 ID 持久化
  4. MCP stdio 执行 `lightroom_xmp_sidecar`（inspect + patch-copy）、`lightroom_hdr_and_profiles`（HDR10-PQ 契约 + XMP 读写）
  5. 真机 `export_photos` 导出 4272×2848 JPEG 并通过 `lightroom_verify_deliverable` Layer 3 物理 DRC（`sRGB IEC61966-2.1`, `240 DPI`, `violations=[]`）
  6. 源 RAW、模板目录与原插件文件 SHA-256 精确零变动恢复，退出零残留进程。

## 核心架构与目录

| 模块 | 路径 | 说明 |
| --- | --- | --- |
| MCP 本地入口与 8 配方 | `scripts/lightroom-mcp-local.mjs`、`scripts/mcp/lightroom-recipes.mjs` | 统一暴露 80 工具（含 XMP/ACR 保护、HDR/Profile、交付物理 DRC、选片/批同步/合成、观察者与守护进程） |
| Lightroom 15.0 Lua 扩展 | `scripts/lightroom-plugin-ext/HandlerCreative15.lua`、`install-ext.mjs` | 去反光、除路人、点颜色色板、镜头模糊、蒙版布尔运算、增量目录索引、变更观察者及 SHA-256 精确回滚 |
| 既有工作流 | `scripts/workflows/lightroom/` | 连拍选片（YuNet/眼部关键点）、白名单批同步、AI 降噪与蒙版、曝光融合与全景拼接 |
| 15.0 上游补丁 | `patches/lightroom-15.0/` | 上游 0.27.0 兼容性补丁与校验清单 |
| 单写者守护进程与内核 | `scripts/daemon/`、`scripts/core/` | SQLite WAL 账本、VRAM 仲裁器、色彩契约与 `verify_engine.py` |

## 安装与配置

```powershell
# 1. 安装 Node 与 Python 依赖
npm ci --ignore-scripts
python -m pip install -r requirements.txt

# 2. 安装上游 Lightroom 插件并生成本地配置
node node_modules/@mskalski/lightroom-mcp/dist/index.js install-plugin
node scripts/setup-local.mjs --configure

# 3. （可选）退出 Lightroom 后安装 Lightroom 15.0 Lua 扩展（支持一键 --rollback）
$plugin = Join-Path $env:APPDATA 'Adobe\Lightroom\Modules\LightroomMCP.lrplugin'
node scripts/lightroom-plugin-ext/install-ext.mjs --dry-run --plugin-dir $plugin
node scripts/lightroom-plugin-ext/install-ext.mjs --install --plugin-dir $plugin
```

复制 [`mcp.config.example.json`](mcp.config.example.json) 或 [`codex.config.example.toml`](codex.config.example.toml)，替换本机绝对路径后注册到 MCP 客户端。如本机已有其他 `lightroom-mcp` 实例占用 `58763/58764`，可通过环境变量 `LIGHTROOM_MCP_REQUEST_PORT` / `LIGHTROOM_MCP_RESPONSE_PORT` 隔离端口。

## 验证命令

```powershell
# 离线单测（不启动 Lightroom）
node --test tests/test_core_kernel.mjs tests/test_creative_host_daemon.mjs tests/test_lightroom_mcp_local.mjs tests/test_phase2_pro_expansion.mjs tests/test_phase3_tail_and_pipelines.mjs
python -m unittest tests/test_photo_triage.py tests/test_phase3_tail_and_pipelines.py

# 隔离真机全量 E2E（指定隔离端口与测试 RAW）
$env:PHASE4_LIGHTROOM_FIXTURE = 'C:\path\to\sample.cr2'
node scripts/spikes/live-e2e-lightroom.mjs --dry-run
node scripts/spikes/live-e2e-lightroom.mjs --out-dir ./runs/live-lrc --request-port 58973 --response-port 58974
```

## 恢复与安全守则

- **严禁强制结束正在加载插件的 Lightroom 进程**（可能导致 Lightroom 自动禁用插件）；如需卸载 15.0 扩展请使用 `install-ext.mjs --rollback`。
- 源 RAW 与伴随 `.acr` 文件永不原地覆盖；不同调色方案请使用虚拟副本。第三方许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
