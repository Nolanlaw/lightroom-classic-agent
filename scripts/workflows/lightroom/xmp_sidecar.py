"""Inspect XMP and patch a new copy, preserving Lightroom 15 ACR companions."""

import argparse
from hashlib import file_digest
import json
import os
from pathlib import Path
import re
import shutil
import sys
from xml.dom import Node, minidom
from xml.etree import ElementTree as ET
from xml.parsers.expat import ExpatError


NS = {
    "x": "adobe:ns:meta/",
    "rdf": "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
    "xmp": "http://ns.adobe.com/xap/1.0/",
    "crs": "http://ns.adobe.com/camera-raw-settings/1.0/",
    "photoshop": "http://ns.adobe.com/photoshop/1.0/",
    "dc": "http://purl.org/dc/elements/1.1/",
}
XMLNS = "http://www.w3.org/2000/xmlns/"
RDF = NS["rdf"]
CRS = NS["crs"]
PROPERTY = re.compile(r"(xmp|crs|photoshop|dc):([A-Za-z_][A-Za-z0-9_.-]*)\Z")
DESCRIPTION = f"{{{RDF}}}Description"
PROCESS_VERSION = f"{{{CRS}}}ProcessVersion"


class XmpTreeBuilder(ET.TreeBuilder):
    def doctype(self, name, pubid, system):
        raise ValueError("XMP cannot contain a document type declaration")


def parse(data):
    tree = ET.fromstring(data, parser=ET.XMLParser(target=XmpTreeBuilder()))
    rdf = f"{{{RDF}}}RDF"
    container = tree if tree.tag == rdf else tree.find(rdf)
    descriptions = [] if container is None else container.findall(DESCRIPTION)
    if not descriptions:
        raise ValueError("XMP must contain a top-level rdf:Description")
    return descriptions


def process_versions(descriptions):
    return [
        value for desc in descriptions
        for value in ([desc.attrib[PROCESS_VERSION]] if PROCESS_VERSION in desc.attrib else [])
        + [(child.text or "") for child in desc.findall(PROCESS_VERSION)]
    ]


def file_record(path):
    with path.open("rb") as stream:
        digest = file_digest(stream, "sha256").hexdigest()
        size = os.fstat(stream.fileno()).st_size
    return {"path": str(path), "bytes": size, "sha256": digest}


def acr_companions(source, raw=None):
    names = {source.with_suffix(".acr").name.casefold()}
    if raw is not None:
        names.update({raw.with_suffix(".acr").name.casefold(), (raw.name + ".acr").casefold()})
    companions = []
    for directory in sorted({source.parent, raw.parent if raw else source.parent}):
        for path in sorted(directory.iterdir()):
            if path.name.casefold() not in names:
                continue
            if not path.is_file():
                raise ValueError(f"ACR companion is not a readable file: {path}")
            if not any(path.samefile(prior) for prior in companions):
                companions.append(path)
    return companions


def read_sidecar(source_path, raw_path=None, require_acr=False):
    source = Path(source_path).absolute()
    if source.suffix.lower() != ".xmp":
        raise ValueError("source_path must name an XMP sidecar")
    raw = Path(raw_path).absolute() if raw_path else None
    if raw is not None and (not raw.is_file() or source.samefile(raw)):
        raise ValueError("raw_path must identify a separate existing asset")
    data = source.read_bytes()
    descriptions = parse(data)
    companions = acr_companions(source, raw)
    if require_acr and not companions:
        raise ValueError("Required .acr companion was not found")
    return source, raw, data, descriptions, companions


def inspection(source, raw, data, descriptions, companions):
    document = minidom.parseString(data)
    prefixes = {}
    for element in document.getElementsByTagName("*"):
        for attr in element.attributes.values():
            if attr.namespaceURI == XMLNS:
                prefixes.setdefault(attr.localName if attr.prefix else "", set()).add(attr.value)
    settings = []
    for description in descriptions:
        record = {name.split("}", 1)[1]: value for name, value in description.attrib.items()
                  if name.startswith(f"{{{CRS}}}")}
        for child in description:
            if child.tag.startswith(f"{{{CRS}}}") and not len(child) and not child.attrib:
                record.setdefault(child.tag.split("}", 1)[1], child.text or "")
        settings.append(record)
    return {
        "ok": True, "source_path": str(source), "raw_path": str(raw) if raw else None,
        "process_versions": process_versions(descriptions), "camera_raw": settings,
        "namespaces": {key: sorted(values) for key, values in sorted(prefixes.items())},
        "acr_companions": [file_record(path) for path in companions],
    }


def inspect_sidecar(source_path, raw_path=None, require_acr=False):
    return inspection(*read_sidecar(source_path, raw_path, require_acr))


def patch_xml(data, updates, original_process_versions):
    if not isinstance(updates, dict) or not updates or len(updates) > 64:
        raise ValueError("updates must be an object with 1–64 namespaced scalar properties")
    document = minidom.parseString(data)
    rdf = document.getElementsByTagNameNS(RDF, "RDF")[0]
    descriptions = [node for node in rdf.childNodes if node.nodeType == Node.ELEMENT_NODE
                    and node.namespaceURI == RDF and node.localName == "Description"]
    for key, value in updates.items():
        name = PROPERTY.fullmatch(key)
        if not name or key == "crs:ProcessVersion":
            raise ValueError(f"Unsupported or protected XMP property: {key}")
        prefix, local = name.groups()
        uri = NS[prefix]
        if value is not None and type(value) not in (str, int, float, bool):
            raise ValueError(f"{key} requires a scalar or null")
        text = value if isinstance(value, str) else json.dumps(value, allow_nan=False)
        if len(text) > 4096:
            raise ValueError(f"XMP value exceeds 4096 characters: {key}")
        matches = []
        for desc in descriptions:
            attr = desc.getAttributeNodeNS(uri, local)
            if attr is not None:
                matches.append((desc, attr))
            matches.extend((desc, child) for child in desc.childNodes
                           if child.nodeType == Node.ELEMENT_NODE and
                           child.namespaceURI == uri and child.localName == local)
        if len(matches) > 1:
            raise ValueError(f"{key} appears more than once")
        if matches:
            desc, node = matches[0]
            if node.nodeType == Node.ATTRIBUTE_NODE:
                if value is None:
                    desc.removeAttributeNode(node)
                else:
                    node.value = text
            else:
                if node.attributes.length or any(child.nodeType not in
                        (Node.TEXT_NODE, Node.CDATA_SECTION_NODE) for child in node.childNodes):
                    raise ValueError(f"{key} is a structured XMP property")
                if value is None:
                    desc.removeChild(node)
                else:
                    for child in list(node.childNodes):
                        node.removeChild(child)
                    node.appendChild(document.createTextNode(text))
        elif value is not None:
            candidates = [desc for desc in descriptions if
                          any(attr.namespaceURI == uri for attr in desc.attributes.values()) or
                          any(child.namespaceURI == uri for child in desc.childNodes
                              if child.nodeType == Node.ELEMENT_NODE)]
            targets = candidates or descriptions
            if len(targets) != 1:
                raise ValueError(f"Cannot select a unique rdf:Description for {key}")
            desc = targets[0]
            bound = None
            parent = desc
            while parent.nodeType == Node.ELEMENT_NODE and bound is None:
                declaration = parent.getAttributeNodeNS(XMLNS, prefix)
                bound = declaration.value if declaration is not None else None
                parent = parent.parentNode
            if bound not in (None, uri):
                raise ValueError(f"Namespace prefix {prefix} is already bound to another URI")
            if bound is None:
                desc.setAttributeNS(XMLNS, f"xmlns:{prefix}", uri)
            desc.setAttributeNS(uri, key, text)
    encoded = document.toxml(encoding="utf-8")
    if process_versions(parse(encoded)) != original_process_versions:
        raise ValueError("crs:ProcessVersion changed during serialization")
    return encoded


def assert_new(target, protected):
    if os.path.lexists(target):
        for source in protected:
            if target.exists() and target.samefile(source):
                raise FileExistsError(f"Output aliases protected input: {target}")
        raise FileExistsError(f"Output already exists: {target}")


def patch_copy(source_path, output_path, updates, raw_path=None, require_acr=False):
    source, raw, data, descriptions, companions = read_sidecar(source_path, raw_path, require_acr)
    output = Path(output_path).absolute()
    if output.suffix.lower() != ".xmp":
        raise ValueError("output_path must name a new .xmp file")
    if len(companions) > 1:
        raise ValueError("Multiple distinct ACR companions found; resolve the ambiguous association first")
    acr_output = output.with_suffix(".acr") if companions else None
    protected = [source, *companions] + ([raw] if raw else [])
    assert_new(output, protected)
    # An unrelated companion beside the new XMP would be picked up by Lightroom.
    assert_new(output.with_suffix(".acr"), protected)
    encoded = patch_xml(data, updates, process_versions(descriptions))
    created = {}
    try:
        if acr_output:
            with companions[0].open("rb") as original, acr_output.open("xb") as target:
                created[acr_output] = os.fstat(target.fileno())
                shutil.copyfileobj(original, target)
        with output.open("xb") as target:
            created[output] = os.fstat(target.fileno())
            target.write(encoded)
        result = inspection(source, raw, encoded, parse(encoded), companions)
        result["output_path"] = str(output)
        result["output_acr"] = file_record(acr_output) if acr_output else None
        if acr_output and result["output_acr"]["sha256"] != result["acr_companions"][0]["sha256"]:
            raise ValueError("ACR companion changed while copying")
        return result
    except (OSError, ValueError, ExpatError, ET.ParseError):
        for path, identity in reversed(list(created.items())):
            if path.exists() and os.path.samestat(path.stat(), identity):
                path.unlink()
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    for name in ("inspect", "patch-copy"):
        command = sub.add_parser(name)
        command.add_argument("source_path")
        command.add_argument("--raw-path")
        command.add_argument("--require-acr", action="store_true")
        if name == "patch-copy":
            command.add_argument("output_path")
            command.add_argument("--updates", required=True)
    args = parser.parse_args(argv)
    try:
        if args.action == "inspect":
            result = inspect_sidecar(args.source_path, args.raw_path, args.require_acr)
        else:
            result = patch_copy(args.source_path, args.output_path, json.loads(args.updates),
                                args.raw_path, args.require_acr)
    except (OSError, ValueError, ET.ParseError, ExpatError) as error:
        print(str(error), file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
