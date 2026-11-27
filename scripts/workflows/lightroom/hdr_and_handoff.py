"""Prepare Lightroom HDR sidecars, watched imports and print album handoffs."""

from hashlib import sha256
import io
import json
import math
import os
from pathlib import Path
import re
import shutil
import sys
from xml.dom import Node, minidom
from xml.etree.ElementTree import ParseError
from xml.parsers.expat import ExpatError

if __package__:
    from . import xmp_sidecar as xmp
    from ...core.color_pipeline_contract import verify_delivery_profile
else:
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
    from scripts.workflows.lightroom import xmp_sidecar as xmp
    from scripts.core.color_pipeline_contract import verify_delivery_profile


RAW_TIFF = frozenset(".3fr .arw .cr2 .cr3 .dng .erf .fff .iiq .mos .mrw .nef .nrw .orf .pef .raf .raw .rw2 .sr2 .srw .tif .tiff .x3f".split())
PRINT_FORMATS = frozenset((".tif", ".tiff", ".jpg", ".jpeg", ".png"))
HDR_PROFILES = ("hdr10-pq", "hdr-hlg")
HDR_FIELDS = {"HDREditMode", "HDRMaxValue", "SDRBrightness", "SDRContrast", "PresetAmount"}
INITIAL_DEVELOP = {
    "Exposure2012": (-5, 5), "Contrast2012": (-100, 100), "Highlights2012": (-100, 100),
    "Shadows2012": (-100, 100), "Whites2012": (-100, 100), "Blacks2012": (-100, 100),
    "Vibrance": (-100, 100), "Saturation": (-100, 100),
}
HASH = re.compile(r"[a-f0-9]{64}\Z")
S2 = ("LrC 15.0 S2: LrDevelopController.toggleHdrEditMode and isHdrEditMode were unavailable. "
      "Use explicit XMP sidecar settings and set_develop_settings on a virtual or working copy, then read back.")


def fields(value, required=(), optional=()):
    if not isinstance(value, dict) or not set(required) <= value.keys() or not value.keys() <= set(required) | set(optional):
        raise ValueError("Unexpected or missing workflow fields")


def absolute(value):
    path = Path(value)
    if not path.is_absolute() or ".." in path.parts or "\x00" in str(path):
        raise ValueError("Use an absolute filesystem path")
    if os.name == "nt" and (re.match(r"^\\\\[?.]\\", str(path)) or any(
            ":" in part or part.endswith((" ", ".")) or Path(part).is_reserved() for part in path.parts[1:])):
        raise ValueError("Use an ordinary Windows path")
    return path


def exact_text(value, label):
    if (not isinstance(value, str) or not value.strip() or len(value) > 256 or
            re.search(r"[\x00-\x1f\ud800-\udfff\ufffe\uffff]", value)):
        raise ValueError(f"{label} must be a nonempty XML-safe string")
    return value


def number(value, label, low, high):
    if type(value) not in (int, float) or not low <= value <= high:
        raise ValueError(f"{label} must be between {low} and {high}")
    return value


def hash_value(value):
    if not isinstance(value, str) or not HASH.fullmatch(value):
        raise ValueError("Expected a lowercase SHA-256")
    return value


def settings(updates):
    ranges = {"HDRMaxValue": (0, 10000), "SDRBrightness": (-100, 100), "SDRContrast": (-100, 100),
              "PresetAmount": (0, 200), "Amount": (0, 2)}
    fields(updates, optional=("crs:" + key for key in (*HDR_FIELDS, "Look", "Amount")))
    if not updates:
        raise ValueError("Supply at least one HDR or profile setting")
    result = {}
    for qualified, value in updates.items():
        key = qualified.split(":")[1]
        if key == "HDREditMode":
            if type(value) is not bool:
                raise ValueError("crs:HDREditMode must be a boolean")
            result[qualified] = "True" if value else "False"
        elif key == "Look":
            result[qualified] = exact_text(value, qualified)
        else:
            result[qualified] = number(value, qualified, *ranges[key])
    return result


def children(node, uri, local):
    return [child for child in node.childNodes if child.nodeType == Node.ELEMENT_NODE and
            child.namespaceURI == uri and child.localName == local]


def scalar_property(node, local, value=None):
    attr = node.getAttributeNodeNS(xmp.CRS, local)
    props = children(node, xmp.CRS, local)
    if len(props) + bool(attr) > 1:
        raise ValueError(f"crs:{local} appears more than once within crs:Look")
    if attr:
        if value is not None:
            attr.value = str(value)
        return attr.value
    if props:
        prop = props[0]
        if prop.attributes.length or any(c.nodeType not in (Node.TEXT_NODE, Node.CDATA_SECTION_NODE) for c in prop.childNodes):
            raise ValueError(f"crs:{local} must be scalar within crs:Look")
        if value is not None:
            for child in list(prop.childNodes):
                prop.removeChild(child)
            prop.appendChild(node.ownerDocument.createTextNode(str(value)))
        return "".join(c.data for c in prop.childNodes)
    if value is not None:
        node.setAttributeNS(xmp.XMLNS, "xmlns:crs", xmp.CRS)
        if node.getAttributeNS(xmp.RDF, "parseType") == "Resource":
            prop = node.ownerDocument.createElementNS(xmp.CRS, "crs:" + local)
            prop.appendChild(node.ownerDocument.createTextNode(str(value)))
            node.appendChild(prop)
        else:
            node.setAttributeNS(xmp.CRS, "crs:" + local, str(value))
        return str(value)
    return None


def look_resource(data, name=None, amount=None):
    doc = minidom.parseString(data)
    rdf = doc.getElementsByTagNameNS(xmp.RDF, "RDF")[0]
    descriptions = children(rdf, xmp.RDF, "Description")
    looks = [look for desc in descriptions for look in children(desc, xmp.CRS, "Look")]
    if len(looks) > 1 or any(desc.hasAttributeNS(xmp.CRS, "Look") for desc in descriptions):
        raise ValueError("Expected one structured crs:Look resource")
    if not looks and name is None and amount is None:
        return data, None
    if not looks:
        targets = [desc for desc in descriptions if any(a.namespaceURI == xmp.CRS for a in desc.attributes.values()) or
                   any(child.namespaceURI == xmp.CRS for child in desc.childNodes if child.nodeType == Node.ELEMENT_NODE)]
        if name is None or len(targets or descriptions) != 1:
            raise ValueError("Adding a Look requires its name and one unambiguous develop description")
        look = doc.createElementNS(xmp.CRS, "crs:Look")
        look.setAttributeNS(xmp.XMLNS, "xmlns:crs", xmp.CRS)
        look.setAttributeNS(xmp.XMLNS, "xmlns:rdf", xmp.RDF)
        look.appendChild(doc.createElementNS(xmp.RDF, "rdf:Description"))
        (targets or descriptions)[0].appendChild(look)
    else:
        look = looks[0]
    nested = children(look, xmp.RDF, "Description")
    if len(nested) > 1 or (nested and (look.hasAttributeNS(xmp.CRS, "Amount") or children(look, xmp.CRS, "Amount"))):
        raise ValueError("Ambiguous crs:Look resource")
    resource = nested[0] if nested else look
    existing = scalar_property(resource, "Name")
    if name is not None and existing is not None and name != existing:
        raise ValueError("Provide a sidecar with the intended installed Look. Existing Look metadata identifies its profile.")
    read_name = scalar_property(resource, "Name", name)
    read_amount = scalar_property(resource, "Amount", amount)
    if read_amount is not None:
        try:
            read_amount = number(float(read_amount), "crs:Look/crs:Amount", 0, 2)
        except ValueError as error:
            raise ValueError("crs:Look/crs:Amount must be numeric in [0,2]") from error
    return doc.toxml(encoding="utf-8"), {"name": read_name, "amount": read_amount}


def write_sidecar(output, encoded, companions, protected):
    acr_output = output.with_suffix(".acr")
    xmp.assert_new(output, protected)
    xmp.assert_new(acr_output, protected)
    copied = {}
    try:
        if companions:
            with companions[0].open("rb") as source, acr_output.open("xb") as target:
                copied[acr_output] = os.fstat(target.fileno())
                shutil.copyfileobj(source, target)
            if xmp.file_record(acr_output)["sha256"] != xmp.file_record(companions[0])["sha256"]:
                raise ValueError("The copied ACR does not match its source")
        with output.open("xb") as target:
            copied[output] = os.fstat(target.fileno())
            target.write(encoded)
    except (OSError, ValueError):
        for path, identity in reversed(list(copied.items())):
            if path.is_file() and os.path.samestat(path.stat(), identity):
                path.unlink()
        raise
    return xmp.file_record(acr_output) if companions else None


def hdr_and_profiles(args):
    fields(args, ("mode", "source_path"),
           ("raw_path", "require_acr", "output_path", "updates", "delivery_profile", "color_contract"))
    mode = args["mode"]
    if mode not in ("inspect", "patch-copy"):
        raise ValueError("Use inspect or patch-copy")
    require_acr = args.get("require_acr", False)
    if type(require_acr) is not bool:
        raise ValueError("require_acr must be boolean")
    source, raw, data, descriptions, companions = xmp.read_sidecar(
        absolute(args["source_path"]), absolute(args["raw_path"]) if "raw_path" in args else None, require_acr)
    profile, contract = args.get("delivery_profile"), args.get("color_contract")
    if (profile is None) != (contract is None) or (profile is not None and profile not in HDR_PROFILES):
        raise ValueError("Provide an hdr10-pq or hdr-hlg profile together with its color contract")
    color = verify_delivery_profile(contract, contract, profile, base_dir=source.parent) if profile else None
    if color is not None and not color["passed"]:
        return {"ok": False, "code": color["violations"][0]["code"], "color_validation": color}
    output, output_acr, develop = None, None, None
    if mode == "patch-copy":
        if "output_path" not in args or "updates" not in args:
            raise ValueError("patch-copy requires output_path and updates")
        update = settings(args["updates"])
        if update.get("crs:HDREditMode") == "True" and color is None:
            raise ValueError("Enabling HDR requires an HDR delivery contract")
        if profile and update.get("crs:HDREditMode") == "False":
            raise ValueError("HDR delivery requires enabled HDR editing")
        output = absolute(args["output_path"])
        if output.suffix.lower() != ".xmp" or len(companions) > 1:
            raise ValueError("Use a new .xmp destination and at most one unambiguous ACR companion")
        name, amount = update.pop("crs:Look", None), update.pop("crs:Amount", None)
        develop = {key[4:]: args["updates"][key] for key in update}
        if update:
            updated = xmp.patch_xml(data, update, xmp.process_versions(descriptions))
        else:
            updated = data
        encoded, look = look_resource(updated, name, amount)
        if xmp.process_versions(xmp.parse(encoded)) != xmp.process_versions(descriptions):
            raise ValueError("Look edit changed crs:ProcessVersion")
        protected = [source, *companions, *([raw] if raw else [])]
        output_acr = write_sidecar(output, encoded, companions, protected)
        data, descriptions = encoded, xmp.parse(encoded)
    elif "output_path" in args or "updates" in args:
        raise ValueError("Output and updates require patch-copy")
    else:
        _, look = look_resource(data)
    receipt = xmp.inspection(source, raw, data, descriptions, companions)
    return {**receipt, "delivery_profile": profile, "color_validation": color, "look": look,
            "hdr_profile_fields": [{k: v for k, v in record.items() if k in HDR_FIELDS}
                                   for record in receipt["camera_raw"]],
            "output_path": str(output) if output else None, "output_acr": output_acr,
            "catalog_handoff": ({"tool": "set_develop_settings", "settings": develop,
                                 "target": "virtual_or_working_copy", "readback_required": True,
                                 "import_sidecar": str(output)} if output else None),
            "s2_evidence": S2}


def publish_manifest(payload, path, protected):
    if path is None:
        return payload
    output = absolute(path)
    if output.suffix.lower() != ".json":
        raise ValueError("manifest_path must name a new .json file")
    xmp.assert_new(output, protected)
    with output.open("xb") as stream:
        stream.write(json.dumps(payload, ensure_ascii=False, allow_nan=False, indent=2).encode("utf-8"))
    return {**payload, "manifest_path": str(output)}


def watch_intake(args):
    fields(args, ("mode", "watch_directory"), ("known_sources", "initial_settings", "manifest_path"))
    directory = absolute(args["watch_directory"])
    if not directory.is_dir():
        raise ValueError("watch_directory must identify an existing directory")
    known = args.get("known_sources", {})
    if not isinstance(known, dict):
        raise ValueError("known_sources must map path to SHA-256")
    known = {os.path.normcase(str(absolute(path))): hash_value(digest) for path, digest in known.items()}
    initial = args.get("initial_settings", {})
    fields(initial, optional=INITIAL_DEVELOP)
    initial = {key: number(value, key, *INITIAL_DEVELOP[key]) for key, value in initial.items()}
    items, protected = [], []
    for path in sorted(directory.iterdir(), key=lambda p: (p.name.casefold(), p.name)):
        if path.suffix.lower() not in RAW_TIFF or path.is_symlink() or not path.is_file():
            continue
        before = path.stat()
        record = xmp.file_record(path)
        after = path.stat()
        if not os.path.samestat(before, after) or (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
            raise ValueError(f"Input changed during intake: {path.name}")
        protected.append(path)
        key = os.path.normcase(str(path))
        if known.get(key) == record["sha256"]:
            continue
        task_id = sha256(json.dumps([key, record["sha256"], initial], sort_keys=True).encode("utf-8")).hexdigest()
        items.append({"task_id": task_id, "source": record, "source_immutable": True,
                      "steps": [{"tool": "create_virtual_copies", "source_path": str(path)},
                                {"tool": "set_develop_settings", "target": "returned_copy_id", "settings": initial}]})
    return publish_manifest({"ok": True, "schema": "lightroom-watch-intake/v1", "mode": "watch_intake",
                             "camera_shutter_control": False, "items": items}, args.get("manifest_path"), protected)


def print_album_handoff(args):
    from PIL import Image, ImageCms

    fields(args, ("mode", "images", "trim_width_mm", "trim_height_mm", "bleed_mm"),
           ("min_dpi", "icc_profile_sha256", "manifest_path"))
    width = number(args["trim_width_mm"], "trim_width_mm", 0.1, 10000)
    height = number(args["trim_height_mm"], "trim_height_mm", 0.1, 10000)
    bleed = number(args["bleed_mm"], "bleed_mm", 0, 150)
    minimum = number(args.get("min_dpi", 300), "min_dpi", 300, 10000)
    expected = hash_value(args["icc_profile_sha256"]) if "icc_profile_sha256" in args else None
    if not isinstance(args["images"], list) or not 1 <= len(args["images"]) <= 1000:
        raise ValueError("Provide 1 to 1000 ordered print images")
    paths, pages = [], []
    for item in args["images"]:
        path = absolute(item)
        if path.suffix.lower() not in PRINT_FORMATS or any(path.samefile(prior) for prior in paths):
            raise ValueError("Album pages must be distinct TIFF, JPEG or PNG images")
        paths.append(path)
        source = xmp.file_record(path)
        with Image.open(path) as image:
            image.load()
            dpi = image.info.get("dpi")
            if not dpi or len(dpi) != 2 or any(not math.isfinite(float(n)) or float(n) + 0.01 < minimum for n in dpi):
                raise ValueError(f"{path.name}: both embedded resolution axes must be at least {minimum} DPI")
            dpi = [max(float(n), minimum) for n in dpi]
            required = [math.ceil((trim + 2 * bleed) * res / 25.4 - 1e-9)
                        for trim, res in zip((width, height), dpi)]
            if any(actual < need for actual, need in zip(image.size, required)):
                raise ValueError(f"{path.name}: {list(image.size)} px is smaller than trim plus bleed {required} px")
            icc = image.info.get("icc_profile")
            if not icc:
                raise ValueError(f"{path.name}: embedded ICC is required")
            try:
                profile = ImageCms.ImageCmsProfile(io.BytesIO(icc))
            except (OSError, ValueError, ImageCms.PyCMSError) as error:
                raise ValueError(f"{path.name}: invalid embedded ICC") from error
            color_space = profile.profile.xcolor_space.strip()
            if (image.mode == "CMYK" and color_space != "CMYK") or (image.mode in ("RGB", "RGBA") and color_space != "RGB"):
                raise ValueError(f"{path.name}: image mode and embedded ICC color space differ")
            digest = sha256(icc).hexdigest()
            if expected and digest != expected:
                raise ValueError(f"{path.name}: embedded ICC SHA-256 does not match the print target")
            if xmp.file_record(path) != source:
                raise ValueError(f"{path.name}: print image changed during verification")
            pages.append({"page": len(pages) + 1, "image": source, "size_px": list(image.size), "dpi": dpi,
                          "icc_profile_sha256": digest, "icc_description": ImageCms.getProfileDescription(profile).strip(),
                          "minimum_with_bleed_px": required})
    return publish_manifest({"ok": True, "schema": "lightroom-print-album/v1", "mode": "print_album_handoff",
                             "target_apps": ["Photoshop", "Acrobat"], "trim_mm": [width, height], "bleed_mm": bleed,
                             "pages": pages, "visual_bleed_review_required": True}, args.get("manifest_path"), paths)


def main():
    try:
        data = sys.stdin.buffer.read(2 * 1024**2 + 1)
        if len(data) > 2 * 1024**2:
            raise ValueError("Workflow request exceeds 2 MiB")
        request = json.loads(data)
        fields(request, ("tool", "args"))
        if request["tool"] == "hdr":
            result = hdr_and_profiles(request["args"])
        else:
            modes = {"watch_intake": watch_intake, "print_album_handoff": print_album_handoff}
            if request["tool"] != "handoff" or not isinstance(request["args"], dict) or request["args"].get("mode") not in modes:
                raise ValueError("Unknown Lightroom workflow")
            result = modes[request["args"]["mode"]](request["args"])
    except (OSError, TypeError, ValueError, ParseError, ExpatError) as error:
        result = {"ok": False, "code": "LIGHTROOM_WORKFLOW_INVALID", "error": str(error)}
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
