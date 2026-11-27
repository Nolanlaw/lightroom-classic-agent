---
name: lightroom-classic-agent
description: 通过本机 Lightroom Classic 15.0 MCP（80 工具）与 HandlerCreative15.lua 扩展完成目录增量索引、连拍选片、AI 蒙版/降噪/去反光、点颜色、镜头模糊、HDR/XMP 往返、白名单批同步与导出物理 DRC 验收。
---

先核对本机隔离/工作 Catalog、照片 ID 与端口（默认 58763/58764，避免冲突时可通过 `LIGHTROOM_MCP_REQUEST_PORT` / `LIGHTROOM_MCP_RESPONSE_PORT` 隔离）。默认保护原始 RAW、已有评分/旗标及伴随 `.acr` 文件；多版本调整使用虚拟副本，交付导出必须经 `lightroom_verify_deliverable` 物理 DRC 核验。

完整架构、80 工具清单、Lightroom 15 扩展安装/回滚与配置见 [README.md](README.md) 与 [CHANGELOG.md](CHANGELOG.md)。
