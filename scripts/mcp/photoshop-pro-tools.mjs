import { constants, copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { z } from '../../runtime/photoshop/node_modules/zod/index.js';
import { assertSafeNewOutput } from '../daemon/file-guard.mjs';
import { DaemonClient, ensureDaemonRunning, readDaemonState } from '../daemon/daemon-client.mjs';
import { COLOR_PIPELINE_SCHEMA, ColorPipelineContract, verifyDeliveryProfile } from '../core/color-pipeline-contract.mjs';

const object = z.strictObject;
const name = z.string().min(1).max(250).refine(value => !/[\x00-\x1f]/.test(value), 'Use a name without control characters');
const file = z.string().min(1).max(4096).refine(path => isAbsolute(path) && !path.includes('\0'), 'Use an absolute path');
const scalar = (minimum, maximum) => z.number().min(minimum).max(maximum);
const integer = (minimum, maximum) => z.int().min(minimum).max(maximum);
const percent = scalar(0, 100);
const angle = scalar(-180, 180);
const pixels = scalar(0, 250);
const rgb = z.tuple([integer(0, 255), integer(0, 255), integer(0, 255)]);
const layer = { layer_name: name };
const edits = { source_path: file, output_path: file, dry_run: z.boolean().default(false),
  timeout_ms: integer(1000, 600000).default(30000) };

export const operationKey = z.string().min(1).max(240).refine(value => value.trim() === value &&
  !/[\x00-\x1f]/.test(value), 'Use a nonempty operation key without control characters');
export const daemonControlSchema = object({
  action: z.enum(['health', 'vram', 'get_job', 'claim_job']).default('health'),
  operation_key: operationKey.optional(), ensure_running: z.boolean().default(false),
  dry_run: z.boolean().default(false),
});

export async function connectCreativeDaemon(ensureRunning = false, stateDir) {
  if (ensureRunning) return ensureDaemonRunning({ stateDir });
  const state = readDaemonState(stateDir);
  if (!state) throw Object.assign(new Error('No creative host daemon was published'), { code: 'DAEMON_UNAVAILABLE' });
  const client = new DaemonClient(state);
  const health = await client.health();
  if (health.pid !== state.pid || health.startedAt !== state.startedAt || health.protocolVersion !== state.protocolVersion) {
    throw Object.assign(new Error('Daemon health does not match the published identity'), { code: 'DAEMON_IDENTITY_CHANGED' });
  }
  return client;
}

export async function runDaemonControl(hostApp, args, stateDir) {
  const { action, operation_key, ensure_running, dry_run } = args;
  if (['get_job', 'claim_job'].includes(action) !== (operation_key !== undefined)) {
    throw new Error('Supply operation_key only for get_job or claim_job');
  }
  if (dry_run) return { ok: true, dry_run: true, validated_input: args, generated_jsx: null };
  const client = await connectCreativeDaemon(ensure_running, stateDir);
  if (action === 'get_job') return { ok: true, job: await client.getJobByKey(operation_key) };
  if (action === 'claim_job') {
    let prior;
    try { prior = await client.getJobByKey(operation_key); }
    catch (error) { if (error.status !== 404) throw error; }
    if (prior && prior.spec.hostApp !== hostApp) throw new Error('The operation_key belongs to another desktop host');
    const spec = prior?.spec ?? { operation_key, hostApp, executor: 'noop', mode: 'read',
      payload: { operation: 'daemon_control' } };
    return { ok: true, ...await client.submitOrReclaimJob(spec, { waitForDispatch: false }) };
  }
  const health = await client.health();
  return action === 'vram' ? { ok: true, vram: health.vram } : { ok: true, health };
}

// Camera Raw Filter uses filter-relative white balance, not raw Kelvin values.
const acrKeys = {
  temperature: 'Temp', tint: 'Tint', exposure: 'Ex12', contrast: 'Cr12', highlights: 'Hi12', shadows: 'Sh12',
  whites: 'Wh12', blacks: 'Bk12', texture: 'CrTx', clarity: 'Cl12', dehaze: 'Dhze', vibrance: 'Vibr',
  saturation: 'Strt', sharpening: 'Shrp', noise_reduction: 'LNR ', color_noise_reduction: 'CNR ',
};
const acrSliders = object(Object.fromEntries(Object.keys(acrKeys).map(key => [
  key, (key === 'exposure' ? scalar(-5, 5) : key === 'sharpening' ? integer(0, 150) :
    key.endsWith('noise_reduction') ? integer(0, 100) : integer(-100, 100)).optional(),
]))).refine(settings => Object.keys(settings).length > 0, 'Supply at least one ACR adjustment');

const sliders = z.tuple(Array(4).fill(integer(0, 255)))
  .refine(values => values.every((value, i) => !i || values[i - 1] <= value), 'Split slider values must be ordered');
const channels = { gray: 'Gry ', red: 'Rd  ', green: 'Grn ', blue: 'Bl  ' };
const modes = z.enum(['normal', 'multiply', 'screen', 'overlay', 'softLight', 'hardLight', 'colorDodge',
  'colorBurn', 'linearDodge', 'linearBurn', 'darken', 'lighten', 'difference', 'exclusion']);
const technique = z.enum(['softer', 'precise']);
const contour = z.array(z.tuple([scalar(0, 255), scalar(0, 255)])).min(2).max(16)
  .refine(points => points.every((point, i) => !i || points[i - 1][0] < point[0]), 'Contour x-coordinates must increase');
const effect = { enabled: z.boolean().default(true), mode: modes.default('normal'), opacity: percent.default(100) };
const shade = { ...effect, color: rgb, use_global_light: z.boolean().default(false), angle: angle,
  distance: pixels, spread: percent, size: pixels, noise: percent.default(0),
  contour: contour.optional(), antialias: z.boolean().default(false) };
const glow = { ...effect, color: rgb, technique: technique.default('softer'), spread: percent, size: pixels,
  noise: percent.default(0), range: percent.default(50), jitter: percent.default(0),
  contour: contour.optional(), antialias: z.boolean().default(false) };
const styles = object({
  drop_shadow: object({ ...shade, layer_knocks_out: z.boolean().default(true) }).optional(),
  inner_shadow: object(shade).optional(),
  outer_glow: object(glow).optional(),
  inner_glow: object({ ...glow, source: z.enum(['edge', 'center']).default('edge') }).optional(),
  stroke: object({ ...effect, color: rgb, size: pixels, position: z.enum(['inside', 'center', 'outside']) }).optional(),
  bevel_emboss: object({
    enabled: z.boolean().default(true), style: z.enum(['innerBevel', 'outerBevel', 'emboss', 'pillowEmboss', 'strokeEmboss']),
    technique: z.enum(['smooth', 'chiselHard', 'chiselSoft']).default('smooth'),
    direction: z.enum(['up', 'down']).default('up'), depth: scalar(1, 1000), size: pixels, soften: pixels.default(0),
    angle, altitude: scalar(0, 90), use_global_light: z.boolean().default(false),
    highlight_mode: modes.default('screen'), highlight_color: rgb, highlight_opacity: percent,
    shadow_mode: modes.default('multiply'), shadow_color: rgb, shadow_opacity: percent,
    contour: contour.optional(), antialias: z.boolean().default(false),
  }).optional(),
});

const maskNames = ['Lights_1', 'Lights_2', 'Lights_3', 'Darks_1', 'Darks_2', 'Darks_3', 'Midtones'];
const point = z.tuple([scalar(-100000, 100000), scalar(-100000, 100000)]);
const pathComponent = object({
  operation: z.enum(['combine', 'subtract', 'intersect', 'exclude']).default('combine'),
  closed: z.boolean().default(true),
  points: z.array(object({ anchor: point, left: point.optional(), right: point.optional(), smooth: z.boolean().default(false) }))
    .min(2).max(200).refine(points => points.some(item => item.anchor[0] !== points[0].anchor[0] ||
      item.anchor[1] !== points[0].anchor[1]), 'Path anchors must span distinct points'),
});
const fontSize = scalar(0.1, 1000);
const textShape = object({
  name, content: z.string().min(1).max(8000).refine(value => !value.includes('\0'), 'Text must not contain NUL'),
  font: name, direction: z.enum(['horizontal', 'vertical']).default('horizontal'), size_pt: fontSize,
  origin: point, width_px: scalar(1, 100000), height_px: scalar(1, 100000), leading_pt: fontSize.optional(),
  tracking: integer(-1000, 10000).default(0),
  ranges: z.array(object({ from: integer(0, 8000), to: integer(1, 8000), font: name.optional(),
    size_pt: fontSize.optional(), tracking: integer(-1000, 10000).optional() })).max(100).default([]),
});

const colorFields = object({
  ...edits, format: z.enum(['psd', 'psb', 'exr']).default('psd'),
  operation: z.enum(['inspect', 'assign', 'convert']).default('inspect'),
  color_contract: z.record(z.string(), z.json()), source_contract: z.record(z.string(), z.json()).optional(),
  authorize: object({ reason: name, gamut_conversion: z.boolean().optional(), bit_depth_reduction: z.boolean().optional() }).optional(),
  icc_profile: name.optional(), proof_profile: name.optional(), min_dpi: scalar(300, 10000).default(300),
  print: object({ trim_width_mm: scalar(0.1, 10000), trim_height_mm: scalar(0.1, 10000),
    bleed_mm: scalar(0, 150).default(3) }).optional(),
  intent: z.enum(['relative', 'perceptual', 'saturation', 'absolute']).default('relative'),
});

const commonJsx = String.raw`
function c(id) { return charIDToTypeID(id); }
function s(id) { return stringIDToTypeID(id); }
function command(event, descriptor) { return executeAction(event, descriptor, DialogModes.NO); }
function currentLayer(property) {
  var ref = new ActionReference();
  if (property) ref.putProperty(s("property"), s(property));
  ref.putEnumerated(s("layer"), s("ordinal"), s("targetEnum"));
  return ref;
}
function setLayerProperty(property, descriptor) {
  var d = new ActionDescriptor();
  d.putReference(c("null"), currentLayer(property));
  d.putObject(c("T   "), s(property), descriptor);
  command(s("set"), d);
}
function chooseLayer(container, exactName, matches) {
  for (var i = 0; i < container.layers.length; i++) {
    var item = container.layers[i];
    if (item.name === exactName) matches.push(item);
    if (item.typename === "LayerSet") chooseLayer(item, exactName, matches);
  }
}
function selectLayer(doc, exactName) {
  var matches = [];
  chooseLayer(doc, exactName, matches);
  if (matches.length !== 1) throw new Error("Expected one layer named " + exactName);
  doc.activeLayer = matches[0];
  return matches[0];
}
function putRgb(d, key, value) {
  var color = new ActionDescriptor();
  color.putDouble(c("Rd  "), value[0]);
  color.putDouble(c("Grn "), value[1]);
  color.putDouble(c("Bl  "), value[2]);
  d.putObject(s(key), s("RGBColor"), color);
}
function unit(d, key, type, value) { d.putUnitDouble(s(key), c(type), value); }
function enumValue(d, key, type, value) { d.putEnumerated(s(key), s(type), s(value)); }
function pixelsOf(value) { return Number(value.as("px")); }
function pixelBounds(bounds) {
  var result = [];
  for (var i = 0; i < bounds.length; i++) result.push(pixelsOf(bounds[i]));
  return result;
}
function quote(value) {
  return '"' + value.replace(/[\x00-\x1f"\\\u2028\u2029]/g, function(ch) {
    return "\\u" + ("0000" + ch.charCodeAt(0).toString(16)).slice(-4);
  }) + '"';
}
function receiptJson(value) {
  if (value === null) return "null";
  if (typeof value === "string") return quote(value);
  if (typeof value === "number") return isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean") return String(value);
  var parts = [];
  if (value instanceof Array) {
    for (var i = 0; i < value.length; i++) parts.push(receiptJson(value[i]));
    return "[" + parts.join(",") + "]";
  }
  for (var key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) parts.push(quote(key) + ":" + receiptJson(value[key]));
  }
  return "{" + parts.join(",") + "}";
}
`;

const acrJsx = String.raw`
var target = selectLayer(doc, plan.layer_name);
if (target.typename !== "ArtLayer") throw new Error("Select an editable art layer");
if (target.kind !== LayerKind.SMARTOBJECT) command(s("newPlacedLayer"), new ActionDescriptor());
if (doc.activeLayer.kind !== LayerKind.SMARTOBJECT) throw new Error("Smart Object conversion did not land");
var d = new ActionDescriptor();
d.putString(c("CMod"), "Filter");
d.putEnumerated(c("Sett"), c("Sett"), c("Cst "));
d.putEnumerated(c("WBal"), c("WBal"), c("Cst "));
d.putInteger(c("PrVN"), 5);
d.putInteger(c("PrVe"), 184549376);
for (var key in plan.adjustments) {
  if (key === "exposure") d.putDouble(c(plan.descriptor_keys[key]), plan.adjustments[key]);
  else d.putInteger(c(plan.descriptor_keys[key]), plan.adjustments[key]);
}
command(s("Adobe Camera Raw Filter"), d);
return { layer_name: doc.activeLayer.name, smart_object: true };
`;

const blendRangeJsx = String.raw`
var blendSourceKeys = ["SrcB", "Srcl", "SrcW", "Srcm"];
var blendDestinationKeys = ["DstB", "Dstl", "DstW", "Dstt"];
var blendJsonChannelCodes = { gray: "Gry ", red: "Rd  ", green: "Grn ", blue: "Bl  " };
function parseJsonInt(snippet, pattern) {
  var m = snippet.match(pattern);
  return m ? Number(m[1]) : null;
}
function readLayerBlendRanges(layerDesc) {
  var out = [];
  if (layerDesc && layerDesc.hasKey(s("blendRange"))) {
    var list = layerDesc.getList(s("blendRange"));
    for (var i = 0; i < list.count; ++i) {
      var item = list.getObjectValue(i);
      var chId = item.getReference(c("Chnl")).getEnumeratedValue();
      var src = [], dst = [];
      for (var h = 0; h < 4; ++h) {
        src.push(item.getInteger(c(blendSourceKeys[h])));
        dst.push(item.getInteger(c(blendDestinationKeys[h])));
      }
      out.push({ channel_id: chId, this_layer: src, underlying: dst });
    }
    return out;
  }
  var jsonStr = "";
  try { jsonStr = executeActionGet(currentLayer("json")).getString(s("json")); } catch (ignoreJson) { return out; }
  var marker = jsonStr.indexOf('"blendRange"');
  if (marker < 0) return out;
  var open = jsonStr.indexOf("[", marker), close = jsonStr.indexOf("]", open);
  if (open < 0 || close < 0) return out;
  var body = jsonStr.slice(open + 1, close);
  var objRe = /\{[^{}]*\}/g, match;
  while ((match = objRe.exec(body)) !== null) {
    var chunk = match[0];
    var chMatch = chunk.match(/"channel"\s*:\s*"([^"]+)"/);
    if (!chMatch || !blendJsonChannelCodes[chMatch[1]]) continue;
    var src = [
      parseJsonInt(chunk, /"srcBlackMin"\s*:\s*(-?\d+)/),
      parseJsonInt(chunk, /"srcBlackMax"\s*:\s*(-?\d+)/),
      parseJsonInt(chunk, /"srcWhiteMin"\s*:\s*(-?\d+)/),
      parseJsonInt(chunk, /"srcWhiteMax"\s*:\s*(-?\d+)/)
    ];
    var dst = [
      parseJsonInt(chunk, /"destBlackMin"\s*:\s*(-?\d+)/),
      parseJsonInt(chunk, /"destBlackMax"\s*:\s*(-?\d+)/),
      parseJsonInt(chunk, /"destWhiteMin"\s*:\s*(-?\d+)/),
      parseJsonInt(chunk, /"(?:desaturate|destWhiteMax)"\s*:\s*(-?\d+)/)
    ];
    if (src[0] === null || src[1] === null || src[2] === null || src[3] === null ||
        dst[0] === null || dst[1] === null || dst[2] === null || dst[3] === null) continue;
    out.push({ channel_id: c(blendJsonChannelCodes[chMatch[1]]), this_layer: src, underlying: dst });
  }
  return out;
}
`;

const blendJsx = String.raw`
selectLayer(doc, plan.layer_name);
var prior = executeActionGet(currentLayer()), priorBlendRanges = readLayerBlendRanges(prior), stylesApplied = false;
function applyBlendRanges() {
  var blend = new ActionList(), channels = plan.channel_codes, seen = {};
  for (var i = 0; i < plan.blend_if.length; i++) {
    var spec = plan.blend_if[i], desc = new ActionDescriptor(), ref = new ActionReference();
    var id = c(channels[spec.channel]);
    seen[id] = true;
    ref.putEnumerated(c("Chnl"), c("Chnl"), id);
    desc.putReference(c("Chnl"), ref);
    for (var h = 0; h < 4; h++) {
      desc.putInteger(c(blendSourceKeys[h]), spec.this_layer[h]);
      desc.putInteger(c(blendDestinationKeys[h]), spec.underlying[h]);
    }
    blend.putObject(c("Blnd"), desc);
  }
  for (var j = 0; j < priorBlendRanges.length; j++) {
    var oldSpec = priorBlendRanges[j];
    if (seen[oldSpec.channel_id]) continue;
    var oldDesc = new ActionDescriptor(), oldRef = new ActionReference();
    oldRef.putEnumerated(c("Chnl"), c("Chnl"), oldSpec.channel_id);
    oldDesc.putReference(c("Chnl"), oldRef);
    for (var h = 0; h < 4; h++) {
      oldDesc.putInteger(c(blendSourceKeys[h]), oldSpec.this_layer[h]);
      oldDesc.putInteger(c(blendDestinationKeys[h]), oldSpec.underlying[h]);
    }
    blend.putObject(c("Blnd"), oldDesc);
  }
  var edit = new ActionDescriptor(), fields = new ActionDescriptor();
  edit.putReference(c("null"), currentLayer());
  fields.putList(s("blendRange"), blend);
  edit.putObject(c("T   "), c("Lyr "), fields);
  command(s("set"), edit);
}
function putContour(d, spec, key) {
  if (!spec.contour) return;
  var transfer = new ActionDescriptor(), curve = new ActionList();
  for (var i = 0; i < spec.contour.length; i++) {
    var p = new ActionDescriptor();
    p.putDouble(c("Hrzn"), spec.contour[i][0]);
    p.putDouble(c("Vrtc"), spec.contour[i][1]);
    curve.putObject(c("Pnt "), p);
  }
  transfer.putList(c("Crv "), curve);
  d.putObject(s(key), s("shapeCurveType"), transfer);
}
if (plan.styles) {
  var styleIds = {drop_shadow:"dropShadow", inner_shadow:"innerShadow", outer_glow:"outerGlow",
    inner_glow:"innerGlow", stroke:"frameFX", bevel_emboss:"bevelEmboss"};
  var layerEffects = s("layerEffects");
  var effects = prior.hasKey(layerEffects) ? prior.getObjectValue(layerEffects) : new ActionDescriptor();
  for (var style in plan.styles) {
    var v = plan.styles[style], fx = new ActionDescriptor();
    fx.putBoolean(s("enabled"), v.enabled);
    fx.putBoolean(s("present"), true);
    fx.putBoolean(s("showInDialog"), true);
    if (style === "bevel_emboss") {
      enumValue(fx,"bevelStyle","bevelStyle",v.style);
      enumValue(fx,"bevelTechnique","bevelTechnique",v.technique === "smooth" ? "softMatte" : v.technique);
      enumValue(fx,"bevelDirection","bevelDirection",v.direction === "up" ? "in" : "out");
      unit(fx,"strengthRatio","#Prc",v.depth);
      unit(fx,"blur","#Pxl",v.size); unit(fx,"softness","#Pxl",v.soften);
      unit(fx,"localLightingAltitude","#Ang",v.altitude);
      enumValue(fx,"highlightMode","blendMode",v.highlight_mode);
      enumValue(fx,"shadowMode","blendMode",v.shadow_mode);
      putRgb(fx,"highlightColor",v.highlight_color); putRgb(fx,"shadowColor",v.shadow_color);
      unit(fx,"highlightOpacity","#Prc",v.highlight_opacity);
      unit(fx,"shadowOpacity","#Prc",v.shadow_opacity);
      fx.putBoolean(s("antialiasGloss"), v.antialias);
      putContour(fx,v,"glossContour");
    } else {
      enumValue(fx,"mode","blendMode",v.mode); unit(fx,"opacity","#Prc",v.opacity);
      putRgb(fx,"color",v.color);
      if (style === "stroke") {
        var order = {inside:"insetFrame",center:"centeredFrame",outside:"outsetFrame"};
        enumValue(fx,"style","frameStyle",order[v.position]);
        enumValue(fx,"paintType","frameFill","solidColor");
        unit(fx,"size","#Pxl",v.size);
      } else {
        unit(fx,"chokeMatte","#Pxl",v.spread); unit(fx,"blur","#Pxl",v.size);
        unit(fx,"noise","#Prc",v.noise); fx.putBoolean(s("antiAlias"),v.antialias);
        putContour(fx,v,"transferSpec");
      }
    }
    if (typeof v.angle === "number") {
      fx.putBoolean(s("useGlobalAngle"),v.use_global_light);
      unit(fx,"localLightingAngle","#Ang",v.angle);
    }
    if (typeof v.distance === "number") unit(fx,"distance","#Pxl",v.distance);
    if (typeof v.layer_knocks_out === "boolean") fx.putBoolean(s("layerConceals"),v.layer_knocks_out);
    if (v.technique && (style === "outer_glow" || style === "inner_glow")) {
      enumValue(fx,"glowTechnique","matteTechnique",v.technique === "precise" ? "preciseMatte" : "softerMatte");
      unit(fx,"inputRange","#Prc",v.range); unit(fx,"shadingNoise","#Prc",v.jitter);
    }
    if (v.source) enumValue(fx,"innerGlowSource","innerGlowSource",v.source === "center" ? "centerGlow" : "edgeGlow");
    effects.putObject(s(styleIds[style]),s(styleIds[style]),fx);
    stylesApplied = true;
  }
  if (stylesApplied) {
    if (!effects.hasKey(s("scale"))) unit(effects,"scale","#Prc",100);
    setLayerProperty("layerEffects",effects);
  }
}
if (plan.blend_if && plan.blend_if.length) applyBlendRanges();
return { layer_name: doc.activeLayer.name, styles_applied: stylesApplied };
`;

const blendReopenJsx = String.raw`
selectLayer(reopened, changed.layer_name);
var reopenedProps = executeActionGet(currentLayer()), blendKey = s("blendRange"), effectsKey = s("layerEffects");
var reopenedRanges = readLayerBlendRanges(reopenedProps);
var missing = [];
if (plan.blend_if && plan.blend_if.length && !reopenedRanges.length) missing.push("blendRange");
if (changed.styles_applied && !reopenedProps.hasKey(effectsKey)) missing.push("layerEffects");
if (missing.length) {
  var keys = [];
  for (var i = 0; i < reopenedProps.count; ++i) {
    var key = reopenedProps.getKey(i);
    try { keys.push(typeIDToStringID(key) || typeIDToCharID(key)); }
    catch (unknown) { keys.push(String(key)); }
  }
  throw new Error("Missing " + missing.join(", ") + " after reopen. Layer descriptor keys: " + keys.join(", "));
}
readback.layer_effects_present = reopenedProps.hasKey(effectsKey);
if (plan.blend_if && plan.blend_if.length) {
  var byChannel = {};
  for (var i = 0; i < reopenedRanges.length; ++i) {
    byChannel[reopenedRanges[i].channel_id] = reopenedRanges[i];
  }
  readback.blend_ranges = [];
  for (var i = 0; i < plan.blend_if.length; ++i) {
    var spec = plan.blend_if[i], range = byChannel[c(plan.channel_codes[spec.channel])];
    if (!range) throw new Error("Blend If channel missing after reopen: " + spec.channel);
    var srcRange = range.this_layer, dstRange = range.underlying;
    if (srcRange.join(",") !== spec.this_layer.join(",") || dstRange.join(",") !== spec.underlying.join(",")) {
      throw new Error("Blend If slider values changed after reopen: " + spec.channel +
        " (this layer=" + srcRange.join(",") + ", underlying=" + dstRange.join(",") + ")");
    }
    readback.blend_ranges.push({ channel: spec.channel, this_layer: srcRange, underlying: dstRange });
  }
}
`;

const luminosityJsx = String.raw`
if (doc.mode !== DocumentMode.RGB) throw new Error("Luminosity masks require an RGB source copy");
var originals = doc.componentChannels, masks = {}, requested = {}, i;
for (i = 0; i < plan.masks.length; i++) requested[plan.masks[i]] = true;
function loadComposite() {
  var commandDescriptor = new ActionDescriptor(), target = new ActionReference(), source = new ActionReference();
  target.putProperty(c("Chnl"), c("fsel"));
  commandDescriptor.putReference(c("null"), target);
  source.putEnumerated(c("Chnl"), c("Chnl"), c("RGB "));
  commandDescriptor.putReference(c("T   "), source);
  command(c("setd"), commandDescriptor);
}
function fromSelection(label) {
  var channel = doc.channels.add();
  channel.name = label;
  doc.selection.store(channel, SelectionType.REPLACE);
  return channel;
}
function multiplyFrom(target, source) {
  doc.selection.deselect();
  doc.activeChannels = [target];
  var event = new ActionDescriptor(), calculation = new ActionDescriptor(), reference = new ActionReference();
  reference.putName(c("Chnl"), source.name);
  calculation.putReference(c("T   "), reference);
  calculation.putEnumerated(c("Clcl"), c("Clcn"), c("Mltp"));
  event.putObject(c("With"), c("Clcl"), calculation);
  command(s("applyImageEvent"), event);
  doc.activeChannels = originals;
}
var stems = ["Lights", "Darks"];
for (i = 0; i < stems.length; i++) {
  var stem = stems[i], base = stem + "_1";
  if (doc.channels.length > originals.length) doc.activeChannels = originals;
  loadComposite();
  if (stem === "Darks") doc.selection.invert();
  masks[base] = fromSelection(plan.channel_prefix + base);
  for (var level = 2; level <= 3; level++) {
    var key = stem + "_" + level;
    if (level === 2 && !requested[key] && !requested[stem + "_3"]) continue;
    if (level === 3 && !requested[key]) continue;
    doc.selection.load(masks[stem + "_" + (level - 1)], SelectionType.REPLACE);
    masks[key] = fromSelection(plan.channel_prefix + key);
    multiplyFrom(masks[key], masks[base]);
  }
}
if (requested.Midtones) {
  doc.selection.load(masks.Lights_1, SelectionType.REPLACE);
  masks.Midtones = fromSelection(plan.channel_prefix + "Midtones");
  multiplyFrom(masks.Midtones,masks.Darks_1);
}
doc.activeChannels = originals;
var names = [];
for (var key in masks) {
  if (!requested[key]) masks[key].remove();
  else {
    if (plan.spot) {
      var ink = new SolidColor();
      ink.rgb.red = plan.spot.color[0]; ink.rgb.green = plan.spot.color[1]; ink.rgb.blue = plan.spot.color[2];
      masks[key].kind = ChannelType.SPOTCOLOR;
      masks[key].color = ink;
      masks[key].opacity = plan.spot.solidity;
    }
    names.push(masks[key].name);
  }
}
doc.selection.deselect();
return { channels: names, channel_type: plan.spot ? "spot" : "alpha" };
`;

const vectorJsx = String.raw`
function requireFont(postscriptName) {
  for (var i = 0; i < app.fonts.length; i++) if (app.fonts[i].postScriptName === postscriptName) return;
  throw new Error("Required PostScript font is unavailable: " + postscriptName);
}
var t = plan.typography;
if (t) {
  requireFont(t.font);
  for (var i = 0; i < t.ranges.length; i++) if (t.ranges[i].font) requireFont(t.ranges[i].font);
}
var result = {};
if (plan.path) {
  var operation = { combine: ShapeOperation.SHAPEADD, subtract: ShapeOperation.SHAPESUBTRACT,
    intersect: ShapeOperation.SHAPEINTERSECT, exclude: ShapeOperation.SHAPEXOR };
  var pathComponents = [];
  for (var i = 0; i < plan.path.components.length; i++) {
    var pathComponent = plan.path.components[i], pointInfos = [];
    for (var j = 0; j < pathComponent.points.length; j++) {
      var p = pathComponent.points[j], point = new PathPointInfo();
      point.anchor = p.anchor; point.leftDirection = p.left || p.anchor; point.rightDirection = p.right || p.anchor;
      point.kind = p.smooth ? PointKind.SMOOTHPOINT : PointKind.CORNERPOINT;
      pointInfos.push(point);
    }
    var subpath = new SubPathInfo();
    subpath.closed = pathComponent.closed;
    subpath.operation = operation[pathComponent.operation];
    subpath.entireSubPath = pointInfos;
    pathComponents.push(subpath);
  }
  var path = doc.pathItems.add(plan.path.name,pathComponents);
  result.path = { name: path.name, subpaths: path.subPathItems.length };
}
if (t) {
  var textLayer = doc.artLayers.add();
  textLayer.kind = LayerKind.TEXT; textLayer.name = t.name;
  var item = textLayer.textItem;
  item.kind = TextType.PARAGRAPHTEXT; item.contents = t.content;
  item.font = t.font;
  if (item.font !== t.font) throw new Error("Photoshop substituted the requested font");
  item.direction = t.direction === "vertical" ? Direction.VERTICAL : Direction.HORIZONTAL;
  item.position = [UnitValue(t.origin[0],"px"), UnitValue(t.origin[1],"px")];
  item.width = UnitValue(t.width_px,"px"); item.height = UnitValue(t.height_px,"px");
  item.size = UnitValue(t.size_pt,"pt"); item.tracking = t.tracking;
  if (t.leading_pt) { item.useAutoLeading = false; item.leading = UnitValue(t.leading_pt,"pt"); }
  if (t.ranges.length) {
    var descriptor = executeActionGet(currentLayer("textKey")).getObjectValue(s("textKey"));
    var oldRanges = descriptor.getList(s("textStyleRange"));
    var textStyle = oldRanges.getObjectValue(0).getObjectValue(s("textStyle"));
    var ranges = new ActionList(), expectedFonts = [];
    function addStyle(from, to, override) {
      if (from === to) return;
      var range = new ActionDescriptor(), style = new ActionDescriptor();
      style.fromStream(textStyle.toStream());
      var font = override.font || t.font;
      style.putString(s("fontPostScriptName"),font);
      if (override.size_pt) unit(style,"size","#Pnt",override.size_pt);
      if (typeof override.tracking === "number") style.putInteger(s("tracking"),override.tracking);
      range.putInteger(s("from"),from); range.putInteger(s("to"),to);
      range.putObject(s("textStyle"),s("textStyle"),style);
      ranges.putObject(s("textStyleRange"),range);
      if (expectedFonts.length === 0 || expectedFonts[expectedFonts.length - 1] !== font) expectedFonts.push(font);
    }
    var end = 0;
    for (var i = 0; i < t.ranges.length; i++) {
      addStyle(end,t.ranges[i].from,{});
      addStyle(t.ranges[i].from,t.ranges[i].to,t.ranges[i]);
      end = t.ranges[i].to;
    }
    addStyle(end,t.content.length + 1,{});
    descriptor.putList(s("textStyleRange"),ranges);
    var ref = new ActionReference(), cmd = new ActionDescriptor();
    ref.putEnumerated(s("textLayer"),s("ordinal"),s("targetEnum"));
    cmd.putReference(c("null"),ref);
    cmd.putObject(c("T   "),s("textLayer"),descriptor);
    command(s("set"),cmd);
    var readRanges = executeActionGet(currentLayer("textKey")).getObjectValue(s("textKey")).getList(s("textStyleRange"));
    var actualFonts = [];
    for (var i = 0; i < readRanges.count; i++) {
      var font = readRanges.getObjectValue(i).getObjectValue(s("textStyle")).getString(s("fontPostScriptName"));
      if (actualFonts.length === 0 || actualFonts[actualFonts.length - 1] !== font) actualFonts.push(font);
    }
    if (actualFonts.join("|") !== expectedFonts.join("|")) throw new Error("textStyleRange font readback differs");
  }
  var measured = textLayer.duplicate(), vertical = t.direction === "vertical";
  try {
    var capacity = vertical ? t.width_px : t.height_px;
    if (vertical) measured.textItem.width = UnitValue(Math.max(capacity,30000),"px");
    else measured.textItem.height = UnitValue(Math.max(capacity,30000),"px");
    var bounds = pixelBounds(measured.bounds);
    var flow = vertical ? bounds[2] - bounds[0] : bounds[3] - bounds[1];
    result.typography = { layer_name: textLayer.name, rendered_bounds_px: pixelBounds(textLayer.bounds),
      unbounded_flow_bounds_px: bounds, overflow: flow > capacity + 0.5, direction: t.direction };
  } finally { measured.remove(); }
}
return result;
`;

const colorJsx = String.raw`
function describeDocument() {
  var depth = null;
  try {
    var docRef = new ActionReference();
    docRef.putProperty(c("Prpr"), s("depth"));
    docRef.putEnumerated(c("Dcmn"), c("Ordn"), c("Trgt"));
    var amDepth = executeActionGet(docRef).getInteger(s("depth"));
    if (amDepth === 1 || amDepth === 8 || amDepth === 16 || amDepth === 32) depth = amDepth;
  } catch (unavailable) {}
  if (depth === null) {
    var bits = doc.bitsPerChannel, bpc = String(bits);
    if (bits == BitsPerChannelType.THIRTYTWO || bpc === "BitsPerChannelType.THIRTYTWO") depth = 32;
    else if (bits == BitsPerChannelType.SIXTEEN || bpc === "BitsPerChannelType.SIXTEEN") depth = 16;
    else if (bits == BitsPerChannelType.EIGHT || bpc === "BitsPerChannelType.EIGHT") depth = 8;
    else if (bits == BitsPerChannelType.ONE || bpc === "BitsPerChannelType.ONE") depth = 1;
  }
  return { mode: String(doc.mode), dpi: Number(doc.resolution), bit_depth: depth,
    width_px: pixelsOf(doc.width), height_px: pixelsOf(doc.height), profile: String(doc.colorProfileName) };
}
var before = describeDocument();
if (plan.source_contract && before.bit_depth !== plan.source_contract.bit_depth) throw new Error("Source bit depth differs from its contract");
var warnings = [];
var intents = { relative: Intent.RELATIVECOLORIMETRIC, perceptual: Intent.PERCEPTUAL,
  saturation: Intent.SATURATION, absolute: Intent.ABSOLUTECOLORIMETRIC };
if (plan.operation === "assign") {
  var assign = new ActionDescriptor();
  assign.putString(s("profile"),plan.icc_profile);
  command(s("assignProfile"),assign);
} else if (plan.operation === "convert") {
  doc.convertProfile(plan.icc_profile,intents[plan.intent],true,true);
}
var after = describeDocument();
if (plan.icc_profile && after.profile !== plan.icc_profile) throw new Error("ICC profile did not match the requested profile");
if (after.bit_depth !== plan.color_contract.bit_depth) {
  throw new Error("Bit depth differs from the output contract (actual=" + after.bit_depth +
    ", expected=" + plan.color_contract.bit_depth + ", bpc=" + String(doc.bitsPerChannel) + ")");
}
if (plan.format === "exr" && after.bit_depth !== 32) throw new Error("OpenEXR requires a 32-bit document");
if (plan.print) {
  if (doc.mode !== DocumentMode.CMYK) throw new Error("CMYK separations require a CMYK document");
  if (after.dpi < plan.min_dpi) throw new Error("Document resolution is below print DPI");
  var bleed = plan.print.bleed_mm * 2, scale = after.dpi / 25.4;
  if (after.width_px + 0.5 < (plan.print.trim_width_mm + bleed) * scale ||
      after.height_px + 0.5 < (plan.print.trim_height_mm + bleed) * scale) {
    throw new Error("Document does not cover the trim plus required bleed");
  }
  warnings.push("Document dimensions cover bleed; inspect artwork coverage at trim edges.");
}
if (plan.proof_profile) {
  var proof = new ActionDescriptor();
  proof.putString(s("profile"),plan.proof_profile);
  proof.putBoolean(s("preserve"),false);
  command(s("proofSetup"),proof);
  warnings.push("Review Gamut Warning in the soft proof; gamut coverage is not measured by the profile name.");
} else if (plan.print) {
  warnings.push("Gamut coverage needs evaluation against the delivery ICC profile.");
}
var separations = [];
for (var i = 0; i < doc.componentChannels.length; i++) separations.push(doc.componentChannels[i].name);
return { before: before, after: after, component_channels: separations,
  proof_profile: plan.proof_profile || null, warnings: warnings };
`;

const bodies = {
  photoshop_acr_smart_filter: acrJsx,
  photoshop_blend_if_and_styles: blendJsx,
  photoshop_luminosity_masks_and_channels: luminosityJsx,
  photoshop_vector_path_and_typography: vectorJsx,
  photoshop_color_preflight_and_print: colorJsx,
};

const checks = {
  photoshop_acr_smart_filter: ['smart_object', 'editable_camera_raw_filter', 'camera_raw_descriptor_values_after_reopen'],
  photoshop_blend_if_and_styles: ['blend_range_values_after_reopen', 'editable_layer_effects'],
  photoshop_luminosity_masks_and_channels: ['channel_names_and_kinds_after_reopen', '100_percent_mask_edges'],
  photoshop_vector_path_and_typography: ['editable_bezier_paths', 'text_style_ranges_and_fonts', 'paragraph_overflow'],
  photoshop_color_preflight_and_print: ['bit_depth_after_reopen', 'embedded_icc', 'separations_and_bleed', 'gamut_review'],
};

function jsxLiteral(value) {
  return JSON.stringify(value).replace(/[\u2028\u2029]/g, ch => '\\u' + ch.charCodeAt(0).toString(16));
}

function buildJsx(command, plan, stagePath = plan.output_path) {
  const format = extname(stagePath).toLowerCase();
  const actionName = command.replace(/^photoshop_/, '').replaceAll('_', ' ');
  const blend = command === 'photoshop_blend_if_and_styles';
  const reopen = command === 'photoshop_acr_smart_filter'
    ? String.raw`var copiedLayer = selectLayer(reopened, changed.layer_name);
      var more = executeActionGet(currentLayer("smartObjectMore"));
      if (copiedLayer.kind !== LayerKind.SMARTOBJECT || !more.hasKey(s("smartObjectMore"))) {
        throw new Error("Smart Object readback failed after reopening");
      }
      var obj = more.getObjectValue(s("smartObjectMore"));
      var registered = obj.hasKey(s("filterFX"));
      readback.smart_object = true;
      readback.smart_filter_list_present = registered;
      if (registered) {
        var filterList = obj.getList(s("filterFX"));
        readback.smart_filter_count = filterList.count;
      }` : blend ? blendReopenJsx : '';
  return [
    '(function () {',
    'var plan = ' + jsxLiteral(plan) + ';',
    'var destination = new File(' + jsxLiteral(stagePath.replaceAll('\\', '/')) + ');',
    commonJsx,
    ...(blend ? [blendRangeJsx] : []),
    'function edit(doc) {', bodies[command], '}',
    'function save(doc) {',
    format === '.exr'
      ? 'var d = new ActionDescriptor(), options = new ActionDescriptor(); options.putInteger(s("bitDepth"),32); options.putInteger(s("compression"),2); d.putObject(s("as"),c("EXRf"),options); d.putPath(s("in"),destination); d.putBoolean(s("copy"),true); command(s("save"),d);'
      : format === '.psb'
        ? 'var d = new ActionDescriptor(), options = new ActionDescriptor(); options.putBoolean(s("layers"),true); options.putBoolean(s("embedProfiles"),true); d.putObject(s("as"),s("largeDocumentFormat"),options); d.putPath(s("in"),destination); d.putBoolean(s("copy"),true); command(s("save"),d);'
        : 'var options = new PhotoshopSaveOptions(); options.layers = true; options.embedColorProfile = true; doc.saveAs(destination,options,true,Extension.LOWERCASE);',
    '}',
    String.raw`
if (!/^26[.]8(?:[.]|$)/.test(String(app.version))) throw new Error("Expected Photoshop 26.8");
if (destination.exists) throw new Error("The output already exists");
var file = new File(plan.source_path), source = null, copy = null, reopened = null, opened = false;
var previous = app.documents.length ? app.activeDocument : null, dialogs = app.displayDialogs;
var ruler = app.preferences.rulerUnits, changed = null, slot = "__creativeProHistory";
if ($.global[slot] !== undefined) throw new Error("Phase 2 history scope is already in use");
try {
  app.displayDialogs = DialogModes.NO;
  app.preferences.rulerUnits = Units.PIXELS;
  for (var i = 0; i < app.documents.length; i++) {
    var current = app.documents[i], currentPath = null;
    try { currentPath = current.fullName.fsName; } catch (unsaved) {}
    if (currentPath && currentPath.toLowerCase() === file.fsName.toLowerCase()) { source = current; break; }
  }
  if (!source) { source = app.open(file); opened = true; }
  copy = source.duplicate();
  app.activeDocument = copy;
  $.global[slot] = function () { changed = edit(copy); };
`,
    'app.activeDocument.suspendHistory(' + jsxLiteral(actionName) + ', "$.global.__creativeProHistory()");',
    String.raw`
  if (!changed) throw new Error("No native edit receipt");
  if (destination.exists) throw new Error("The output already exists");
  save(copy);
  copy.close(SaveOptions.DONOTSAVECHANGES); copy = null;
  reopened = app.open(destination);
  var readback = { width_px: pixelsOf(reopened.width), height_px: pixelsOf(reopened.height),
    bits_per_channel: String(reopened.bitsPerChannel), layers: reopened.layers.length };
`,
    reopen,
    String.raw`
  return receiptJson({ok:true, edit:changed, reopen:readback});
} finally {
  delete $.global[slot];
  try {
    if (reopened) reopened.close(SaveOptions.DONOTSAVECHANGES);
    if (copy) copy.close(SaveOptions.DONOTSAVECHANGES);
    if (opened && source) source.close(SaveOptions.DONOTSAVECHANGES);
    if (previous) app.activeDocument = previous;
  } finally {
    app.preferences.rulerUnits = ruler;
    app.displayDialogs = dialogs;
  }
}
})();
`,
  ].join('\n');
}

function checkedPlan(command, args) {
  const { dry_run, timeout_ms, ...plan } = args;
  plan.source_path = resolve(args.source_path);
  const expected = command === 'photoshop_color_preflight_and_print' ? ['.' + plan.format] : ['.psd', '.psb'];
  if (!expected.includes(extname(args.output_path).toLowerCase())) {
    throw new Error('Choose a new output with one of these extensions: ' + expected.join(', '));
  }
  plan.output_path = assertSafeNewOutput([plan.source_path], args.output_path);
  if (command === 'photoshop_acr_smart_filter') plan.descriptor_keys = acrKeys;
  if (command === 'photoshop_blend_if_and_styles') {
    const selected = plan.blend_if?.map(item => item.channel) ?? [];
    if (new Set(selected).size !== selected.length) throw new Error('Supply one split range per channel');
    if (!selected.length && !Object.keys(plan.styles ?? {}).length) throw new Error('Supply blend_if or styles');
    plan.channel_codes = channels;
  }
  if (command === 'photoshop_vector_path_and_typography') {
    if (!plan.path && !plan.typography) throw new Error('Supply path or typography');
    const t = plan.typography;
    if (t) {
      t.content = t.content.replace(/\r\n|\n/g, '\r');
      let previous = 0;
      for (const range of t.ranges) {
        const splitsSurrogate = offset => /[\uD800-\uDBFF]/.test(t.content[offset - 1] ?? '') &&
          /[\uDC00-\uDFFF]/.test(t.content[offset] ?? '');
        if (range.from < previous || range.from >= range.to || range.to > t.content.length ||
            splitsSurrogate(range.from) || splitsSurrogate(range.to)) {
          throw new Error('Use increasing, disjoint UTF-16 style ranges on complete characters');
        }
        previous = range.to;
      }
    }
  }
  if (command === 'photoshop_color_preflight_and_print') {
    const { operation, color_contract, source_contract, authorize, icc_profile, print, format } = plan;
    const options = { baseDir: dirname(plan.source_path) };
    new ColorPipelineContract(color_contract, options);
    if (source_contract) new ColorPipelineContract(source_contract, options);
    if ((operation !== 'inspect') !== Boolean(icc_profile)) throw new Error('Assign and convert require icc_profile');
    if (operation === 'assign' && source_contract && source_contract.bit_depth !== color_contract.bit_depth) {
      throw new Error('ICC assignment cannot change bit depth');
    }
    if (format === 'exr' && (color_contract.bit_depth !== 32 || color_contract.transfer_function !== 'linear' ||
        color_contract.matrix_coefficients !== 'rgb' || print)) {
      throw new Error('OpenEXR requires a 32-bit linear RGB contract without print settings');
    }
    if (print) {
      if (!color_contract.icc_profile_sha256) throw new Error('Print delivery requires an ICC profile hash');
      const report = verifyDeliveryProfile(operation === 'convert' ? source_contract ?? color_contract : color_contract,
        color_contract, 'print-cmyk', { ...options, authorization: authorize });
      if (!report.passed) throw new Error(report.violations[0].code);
    }
  }
  return { plan, dry_run, timeout_ms };
}

async function runEdit(transport, command, args) {
  const { plan, dry_run, timeout_ms } = checkedPlan(command, args);
  if (dry_run) {
    const generated_jsx = buildJsx(command, plan);
    return { ok: true, dry_run, command, validated_input: plan, generated_jsx,
      generated_jsx_bytes: Buffer.byteLength(generated_jsx), reopen_checks: checks[command] };
  }
  if (!statSync(plan.source_path).isFile()) throw new Error('source_path must be an existing file');
  const directory = mkdtempSync(join(dirname(plan.output_path), '.photoshop-phase2-'));
  const staged = join(directory, 'copy' + extname(plan.output_path).toLowerCase());
  let keepStage = false;
  try {
    let result;
    try {
      const response = await transport.execute(buildJsx(command, plan, staged), timeout_ms);
      result = typeof response === 'string' ? JSON.parse(response) : response;
    } catch (error) {
      keepStage = Boolean((error.dispatched && !error.outcomeKnown) || /Script execution timeout/.test(error.message));
      if (keepStage) error.staged_path = staged;
      throw error;
    }
    if (result?.ok !== true || !result.reopen) throw new Error('Missing Photoshop reopen receipt');
    assertSafeNewOutput([plan.source_path], plan.output_path);
    copyFileSync(staged, plan.output_path, constants.COPYFILE_EXCL);
    return { ...result, output_path: plan.output_path, reopen_checks: checks[command] };
  } finally {
    if (!keepStage) rmSync(directory, { recursive: true, force: true });
  }
}

const definitions = {
  photoshop_acr_smart_filter: ['Apply typed Camera Raw settings as an editable Smart Filter in a new copy.',
    object({ ...edits, ...layer, adjustments: acrSliders })],
  photoshop_blend_if_and_styles: ['Set channel-specific split Blend If sliders and native editable layer effects.',
    object({ ...edits, ...layer, blend_if: z.array(object({ channel: z.enum(Object.keys(channels)),
      this_layer: sliders, underlying: sliders })).min(1).max(4).optional(), styles: styles.optional() })],
  photoshop_luminosity_masks_and_channels: ['Build RGB luminosity masks as alpha or spot channels.',
    object({ ...edits, masks: z.array(z.enum(maskNames)).min(1).max(7).refine(items => new Set(items).size === items.length),
      channel_prefix: name.default('Creative_'), spot: object({ color: rgb, solidity: percent }).optional() })],
  photoshop_vector_path_and_typography: ['Build editable Bézier components and inspect horizontal or vertical CJK typography.',
    object({ ...edits, path: object({ name, components: z.array(pathComponent).min(1).max(100) }).optional(),
      typography: textShape.optional() })],
  photoshop_color_preflight_and_print: ['Validate color contracts, explicitly assign or convert ICC, and preflight print or EXR output.', colorFields],
  photoshop_daemon_control: ['Read daemon health, VRAM, or keyed job records and claim a ledger probe.', daemonControlSchema],
};

export function registerPhotoshopProTools(registry, transport) {
  for (const [command, [description, schema]] of Object.entries(definitions)) {
    const inputSchema = z.toJSONSchema(schema, { io: 'input', target: 'draft-7', unrepresentable: 'any' });
    if (command === 'photoshop_color_preflight_and_print') {
      const { $schema, $defs, ...contract } = COLOR_PIPELINE_SCHEMA;
      inputSchema.$defs = $defs;
      inputSchema.properties.color_contract = contract;
      inputSchema.properties.source_contract = contract;
    }
    registry.register(command, {
      tool: { name: command, description, inputSchema },
      async handler(input = {}) {
        let payload;
        try {
          const args = schema.parse(input);
          payload = command === 'photoshop_daemon_control'
            ? await runDaemonControl('photoshop', args) : await runEdit(transport, command, args);
        } catch (error) {
          payload = { ok: false, error: error.message, ...(error.code ? { code: error.code } : {}),
            ...(error.staged_path ? { staged_path: error.staged_path } : {}) };
        }
        return { structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }],
          ...(payload.ok === false ? { isError: true } : {}) };
      },
    });
  }
  return Object.keys(definitions);
}
