# Lightroom Classic Agent

Windows 本机 Lightroom Classic 工作流。已测试 Lightroom Classic 15.0，固定复用 [lightroom-mcp 0.27.0](https://github.com/Automaat/lightroom-mcp/tree/v0.27.0)。在命名的本机 Catalog 内做调整、评级、标记、蒙版、底片处理和导出。Node 通过 stdio 和回环访问插件。

## 配置

```powershell
npm ci --ignore-scripts
node node_modules/@mskalski/lightroom-mcp/dist/index.js install-plugin
node scripts/setup-local.mjs --configure
```

启动 Lightroom Classic，打开准备使用的本机 Catalog。以上安装命令仅安装本地插件。让 Agent 使用生成的 `runtime/lightroom/server-edit.json` 连接。导入时使用 Windows 的原生绝对路径，如 `E:\\photos\\input.tif`，并通过搜索回读照片 ID。需要使用 15.0 的专用路线时先退出 Lightroom，再运行下列命令。

```powershell
$plugin = Join-Path $env:APPDATA 'Adobe\Lightroom\Modules\LightroomMCP.lrplugin'
node scripts/setup-local.mjs --apply-15.0 $plugin
```

安装会核对现有 0.27.0 源文件和覆盖文件的 SHA-256，使用固定的原生降噪入口，并启用通过验收的新增笔刷、脸部皮肤蒙版。其它蒙版保留上游版本判定。使用 `node scripts/setup-local.mjs --restore $plugin` 可恢复固定版插件及服务端。升级插件时请先核对宿主版本及支持范围。

## 工作流

| 任务 | 入口 |
| --- | --- |
| 目录、预览、原生参数和导出 | `scripts/creative-mcp.mjs` 及对应 MCP 工具 |
| 白平衡、曝光、色调和批量处理 | `scripts/workflows/lightroom/batch_sync.mjs` |
| 相对曝光、星级和标记 | `scripts/workflows/lightroom/delta_and_flags.mjs` |
| AI 降噪和局部蒙版 | `scripts/workflows/lightroom/masks_and_denoise.mjs` |
| 近重复、清晰度、人脸和眼睛辅助选片 | `culling/advanced_triage.py`、`culling/lightroom_cull_integrate.mjs` |
| 本机曝光融合与全景拼接 | `scripts/workflows/lightroom/merge-photo-series.py` |

```powershell
node scripts/creative-mcp.mjs runtime/lightroom/server-edit.json .\output\catalog.json
node scripts/workflows/lightroom/masks_and_denoise.mjs --action inspect-capabilities --out .\output\inspect
python scripts/workflows/lightroom/culling/advanced_triage.py --help
node scripts/workflows/lightroom/culling/lightroom_cull_integrate.mjs --help
python scripts/workflows/lightroom/merge-photo-series.py --help
```

选片先从照片 ID 获得预览与素材路径，使用 `advanced_triage.py --roster-json` 写清单，再交给目录写回脚本的 `--manifest`。可用 `--dry-run` 检查变化。默认保护原有评分、旗标和源文件。需要更可靠的眼睛判断时，使用 [YuNet 模型记录](runtime/lightroom/models/yunet-source.json) 和 [MediaPipe Face Landmarker](https://developers.google.com/edge/mediapipe/solutions/vision/face_landmarker)。可选 Python 依赖见 `requirements.txt`。

曝光融合从至少三张对齐并使用同一 ICC 配置的照片生成 16 位 TIFF。全景从有重叠的图像生成 8 位 TIFF。导入这两种 TIFF 后，可继续在 Lightroom 中编辑及导出。Adobe 的原生 HDR DNG、RAW 去鬼影和 Lightroom 自带的选片模型仍依赖相应宿主入口。 [Lightroom SDK 上游范围](https://github.com/Automaat/lightroom-mcp#what-lightrooms-plug-in-sdk-does-not-expose)

## 恢复

需要比较不同调整时使用虚拟副本。对原生计算超时的照片，先通过目录和蒙版检查是否生成，再决定重试。项目与目录各自备份，源照片保持原位。第三方许可见 [Third-party notices](THIRD_PARTY_NOTICES.md)。