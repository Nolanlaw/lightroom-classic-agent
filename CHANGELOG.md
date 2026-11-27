# Changelog

## v0.2.0 (2026-11-27) — Creative Studio OS & Lightroom Classic 15.0 深度扩展

### 新增能力
- **80 工具完整 MCP 界面**（72 项上游 `lightroom-mcp@0.27.0` 能力 + 8 项本地受保护专业配方 `scripts/mcp/lightroom-recipes.mjs`）：
  - `lightroom_xmp_sidecar`（保留命名空间与 `.acr` 伴随文件原样拷贝的 XMP 读写/补丁副本）
  - `lightroom_verify_deliverable`（基于 `verify_engine.py` 的 8/16-bit、ICC SHA-256、DPI 与 100% ROI 物理 DRC）
  - `lightroom_daemon_control`（单写者主机守护进程健康、VRAM 与幂等作业控制）
  - `lightroom_photo_triage`、`lightroom_batch_sync`、`lightroom_merge_photo_series`（统一收编选片、白名单批同步与 HDR/全景合成）
  - `lightroom_hdr_and_profiles`（HDR10-PQ / HLG 色彩契约门禁、`HDREditMode/HDRMaxValue/PresetAmount` XMP 往返与目录交接）
  - `lightroom_watch_and_print_handoff`（RAW/TIFF 增量摄入清单与打印/画册出血几何交接）
- **Lightroom Classic 15.0 原生 Lua 扩展（`scripts/lightroom-plugin-ext/HandlerCreative15.lua` + `install-ext.mjs`）**：
  - 支持 `ai_reflection_removal`（自动调用 `LrDevelopController.goToRemove()` 激活移除工具并读回面板状态）、`ai_distracting_people`、`point_color_swatches`、`lens_blur_bokeh`、`mask_boolean_ops`、`removal_variation`、`edit_in_photoshop`、`export_catalog_delta_index`（增量目录变更索引）、`register_change_observers`（有界 TTL 变更观察者），配套 SHA-256 校验安装与一键精确回滚。
- **单写者主机守护进程与核心内核**：集成 `scripts/daemon/` 与 `scripts/core/`（`ColorPipelineContract`、`WorkOrderIR`、`IncrementalCache`、`VisualServo`、`cross-app-pipeline.mjs`）。
- **隔离真机全量重开 E2E（`scripts/spikes/live-e2e-lightroom.mjs`）**：支持独立端口隔离（`--request-port` / `--response-port`），在真实 Lightroom Classic 15.0 + 真实 Canon `.cr2` RAW 上实测通过空目录导入、5 项 15.0 Lua 扩展、关闭并重开 Catalog、XMP 补丁、HDR10-PQ 契约、真机 4272×2848 JPEG 导出与 Layer 3 物理 DRC，且插件与源 RAW 均按 SHA-256 精确零变动恢复。

### 关键修复
- 修正 `ai_reflection_removal` 在 Lightroom 15.0 下的前置条件：先切换至修改照片模块并调用 `LrDevelopController.goToRemove()`。
- 修正 Windows 同机多 bridge 命名管道端口冲突：支持临时端口覆写与隔离 `APPDATA` 状态目录。
- 强化优雅退出逻辑：交替使用 `CloseMainWindow()` 与温和 `taskkill /PID`（绝不强杀正在加载插件的进程），防止触发 `AgSdkPluginLoader_disabledPluginPaths`，并等待 `.lrcat.lock` 彻底释放后再重开目录。
