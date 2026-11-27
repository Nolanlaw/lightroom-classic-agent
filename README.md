<div align="center">

# Lightroom Classic Agent · Creative Studio OS

**Production-grade local MCP server for Adobe Lightroom Classic 15.0 — 80 tools, 9 native Lua 15.0 extensions, XMP/`.acr` preservation, single-writer daemon & physical DRC.**

[![MCP](https://img.shields.io/badge/Protocol-MCP-1f6feb?style=flat-square)](https://modelcontextprotocol.io/)
[![Release](https://img.shields.io/badge/Release-v0.2.0-2da44e?style=flat-square)](https://github.com/Nolanlaw/lightroom-classic-agent/releases/tag/v0.2.0)
[![Host](https://img.shields.io/badge/Lightroom%20Classic-15.0-31a8ff?style=flat-square)](https://www.adobe.com/products/photoshop-lightroom-classic.html)
[![Live E2E](https://img.shields.io/badge/Live%20Reopen%20%2B%20Export%20DRC-16%2F16%20PASS-2da44e?style=flat-square)](#verified-real-host-benchmarks)
[![License](https://img.shields.io/badge/License-All%20Rights%20Reserved-6e7781?style=flat-square)](LICENSE)

**English** · [简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md) · [Agent Skill](SKILL.md)

---

**Creative Studio OS Suite:**
[Photoshop Agent](https://github.com/Nolanlaw/photoshop-agent) ·
[**Lightroom Classic Agent**](https://github.com/Nolanlaw/lightroom-classic-agent) ·
[DaVinci Resolve Agent](https://github.com/Nolanlaw/davinci-resolve-agent)

</div>

---

## Why Lightroom Classic Agent?

Standard Lightroom bridges expose basic catalog/slider bindings, break silently on Lightroom Classic 15.0 APIs, collide on Windows loopback ports, lose companion `.acr` AI mask files during XMP edits, and never verify exported JPEGs/TIFFs.

**Lightroom Classic Agent** upgrades pinned `@mskalski/lightroom-mcp@0.27.0` with a complete engineering harness:

| Dimension | Typical Lightroom MCP Bridges | Lightroom Classic Agent (`v0.2.0`) |
| :--- | :--- | :--- |
| **Lightroom 15.0 Native APIs** | Missing 15.0 AI tools & incremental catalog hooks | **9 native Lua 15.0 extensions** (`HandlerCreative15.lua`): AI reflection removal (with `goToRemove()`), distracting people, Point Color swatches, Lens Blur bokeh, mask booleans, delta index, TTL observers + **exact SHA-256 install/rollback** |
| **XMP & `.acr` Safety** | Corrupts namespaces or drops binary `.acr` sidecars | **`lightroom_xmp_sidecar`** & **`lightroom_hdr_and_profiles`** write isolated copies while preserving XML namespaces, HDR10-PQ contracts & exact `.acr` SHA-256 |
| **Deliverable QA** | Trusts `export_photos` return flag | **`lightroom_verify_deliverable`** validates real exported pixels: dimensions, 8/16-bit depth, DPI, ICC SHA-256 & 100% ROI crops |
| **Multi-Bridge Isolation** | Windows named pipe collision on `58763/58764` | **Configurable isolated ports & `APPDATA` state** (`LIGHTROOM_MCP_REQUEST_PORT` / `RESPONSE_PORT`) |
| **Plugin & Catalog Safety** | Force-kills trigger `disabledPluginPaths` | **Graceful alternating `CloseMainWindow` + `.lrcat.lock` wait**; zero source RAW or plugin tampering |

---

## Architecture

```mermaid
flowchart LR
  Client["AI Client<br/>Claude / Cursor / Codex / Antigravity"] -->|"MCP stdio (80 tools)"| Facade["lightroom-mcp-local.mjs<br/>72 Upstream + 8 Protected Local Recipes"]
  Facade -->|"Loopback TCP + Auth Token"| Plugin["LightroomMCP.lrplugin<br/>+ HandlerCreative15.lua (9 LrC 15.0 Endpoints)"]
  Facade -->|"Idempotent Ledger / VRAM"| Daemon["Single-Writer Daemon<br/>SQLite WAL · File Guard"]
  Plugin -->|"LrCatalog / LrDevelopController"| Host["Adobe Lightroom Classic 15.0"]
  Host -->|"Catalog Reopen + Real Export"| DRC["Physical DRC Engine (verify_engine.py)<br/>ICC SHA-256 · DPI · Bit Depth · 100% ROI"]
```

---

## Visual Demo (Pre-Public Media Slot)

> _Repository is currently **Private**. Before any public release, drop 2–3 real before/after visuals or 15-second clips here:_
> - `docs/media/demo-triage-culling.png` — Burst culling with YuNet eye-state / sharpness ranking
> - `docs/media/demo-lrc15-reflection-masks.gif` — Lightroom 15.0 reflection removal & AI mask boolean workflow
> - `docs/media/demo-export-drc.png` — Real RAW → catalog reopen → 4272×2848 JPEG export & ICC/DPI verification receipt

---

## Capability Matrix (80 MCP Tools + 9 Lua 15.0 Extensions)

| Layer | Count | Key Capabilities |
| :--- | :---: | :--- |
| **Protected Local Recipes (`lightroom-recipes.mjs`)** | **8** | `lightroom_xmp_sidecar`, `lightroom_verify_deliverable`, `lightroom_daemon_control`, `lightroom_photo_triage`, `lightroom_batch_sync`, `lightroom_merge_photo_series`, `lightroom_hdr_and_profiles`, `lightroom_watch_and_print_handoff` |
| **Upstream Lightroom Classic MCP (`0.27.0`)** | **72** | Catalog search/metadata/previews/duplicates, collections & keywords, develop sliders/presets/snapshots/auto/denoise, Lens Blur, AI/gradient/brush/range masks, point colors, spots, virtual copies, import & export |
| **Lightroom 15.0 Lua Extensions (`HandlerCreative15.lua`)** | **9** | `ai_reflection_removal` (auto `goToRemove()`), `ai_distracting_people`, `point_color_swatches`, `lens_blur_bokeh`, `mask_boolean_ops`, `removal_variation`, `edit_in_photoshop`, `export_catalog_delta_index`, `register_change_observers` |

---

## 1-Minute Quickstart

### Prerequisites
- **Windows 10/11 (x64)** with **Adobe Lightroom Classic 15.0** installed
- **Node.js 22+** (tested on Node.js 24) and **Python 3.12**

### 1. Install Dependencies & Plugin
```powershell
npm ci --ignore-scripts
python -m pip install -r requirements.txt

# Install the pinned upstream Lightroom plugin and generate local config
node node_modules/@mskalski/lightroom-mcp/dist/index.js install-plugin
node scripts/setup-local.mjs --configure

# (Optional) With Lightroom CLOSED, install the SHA-256 verified 15.0 Lua extension
$plugin = Join-Path $env:APPDATA 'Adobe\Lightroom\Modules\LightroomMCP.lrplugin'
node scripts/lightroom-plugin-ext/install-ext.mjs --dry-run --plugin-dir $plugin --allow-external
node scripts/lightroom-plugin-ext/install-ext.mjs --install --plugin-dir $plugin --allow-external
# Exact SHA-256 rollback anytime:
# node scripts/lightroom-plugin-ext/install-ext.mjs --rollback --plugin-dir $plugin --allow-external
```

### 2. Register in Your MCP Client

<details open>
<summary><b>Claude Desktop / Cursor / Antigravity (<code>mcp.config.example.json</code>)</b></summary>

Replace `${CREATIVE_AGENT_ROOT}`, `${NODE_BIN}`, and `${PYTHON_BIN}` with absolute paths (see [mcp.config.example.json](mcp.config.example.json)):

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
<summary><b>Codex CLI (<code>codex.config.example.toml</code>)</b></summary>

Copy [codex.config.example.toml](codex.config.example.toml) into `~/.codex/config.toml` and replace path placeholders.
</details>

### Environment Variables

| Variable | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `LIGHTROOM_MCP_TOOLSETS` | No | `all` | Toolset filter passed to the upstream Lightroom bridge |
| `PYTHON_BIN` | No | System Python 3.12 | Python executable used by XMP, HDR, triage, fusion & DRC helpers |
| `LIGHTROOM_MCP_REQUEST_PORT` | No | `58763` | Override loopback request port to avoid multi-client collisions |
| `LIGHTROOM_MCP_RESPONSE_PORT` | No | `58764` | Override loopback response port |
| `LIGHTROOM_MCP_SKIP_UPSTREAM` | No | _(unset)_ | Set to `1` to expose only the 8 offline-capable local recipes |

---

## Verified Real-Host Benchmarks

Measured directly on **Windows x64 + Adobe Lightroom Classic `15.0`** using a real Canon EOS 450D `.cr2` RAW inside an isolated catalog on ports `58973/58974`:

| Verification Suite | Scope | Measured Result |
| :--- | :--- | :--- |
| **Isolated Live Reopen & Export E2E** | Empty catalog → import `.cr2` → 5 Lua 15.0 endpoints (`ai_reflection_removal`, `point_color_swatches`, `lens_blur_bokeh`, `export_catalog_delta_index`, `register_change_observers`) → full close & catalog reopen → XMP patch → HDR10-PQ contract → real `export_photos` JPEG (4272×2848) → Layer 3 Physical DRC | **16 / 16 PASS** · `sRGB IEC61966-2.1`, `240 DPI`, `violations=[]` · exact plugin & RAW SHA-256 restore · `disabledPluginPaths` empty · 0 stray PIDs |
| **MCP Stdio Surface Benchmark** | 80 tools (full) / 8 tools (local recipes) | Full: Init `822 ms`, List `11.2 ms` · Local-only: Init `348 ms`, List `2.59 ms` |
| **Automated Unit & Metamorphic Tests** | XMP/`.acr` round-trip invariance, HDR contract gates, Lua installer SHA-256 rollback, triage & 16-bit TIFF fusion | **100% PASS** (part of 81/81 full-suite regression + 5/5 chaos) |

---

## Safety Guarantees & Known Boundaries

- **Never Force-Kill Lightroom Classic**: Force-killing `Lightroom.exe` while `LightroomMCP.lrplugin` is loaded can cause Lightroom to add the plugin to `AgSdkPluginLoader_disabledPluginPaths`. Always exit gracefully and verify catalog lock release.
- **Immutable RAW & `.acr` Companion Files**: Sidecar edits always write new output copies and verify identical SHA-256 on original RAWs and `.acr` companions. Use Virtual Copies for A/B grading branches.
- **Honest SDK Boundaries**:
  - Lightroom Classic 15.0 SDK does not expose `toggleHdrEditMode` / `isHdrEditMode` natively (empirically verified); handled cleanly via explicit XMP + `set_develop_settings` handoff.
  - Physical camera tethering (`Tether`) and physical print/book hardware remain offline watch-intake / print-bleed handoff plans.

---

## Testing

```powershell
# Offline regression suite (does not launch Lightroom)
node --test tests/test_core_kernel.mjs tests/test_creative_host_daemon.mjs tests/test_lightroom_mcp_local.mjs tests/test_phase2_pro_expansion.mjs tests/test_phase3_tail_and_pipelines.mjs
python -m unittest tests/test_photo_triage.py tests/test_phase3_tail_and_pipelines.py

# Isolated live host E2E on separate ports
$env:PHASE4_LIGHTROOM_FIXTURE = 'C:\path\to\sample.cr2'
node scripts/spikes/live-e2e-lightroom.mjs --dry-run
node scripts/spikes/live-e2e-lightroom.mjs --out-dir ./runs/live-lrc --request-port 58973 --response-port 58974
```

---

## Roadmap

- [ ] Real multi-RAW portrait burst culling + batch sync ΔE convergence showcase
- [ ] Live round-trip `Lightroom Classic ↔ Photoshop` stacking acceptance on production-size RAWs
- [ ] One-line plugin/extension setup CLI & CI workflow prior to public release

## Third-Party Notices & License

- Third-party open-source dependencies (MIT) are documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and `licenses/`.
- Original code in this private repository is currently **All Rights Reserved** — see [LICENSE](LICENSE).
