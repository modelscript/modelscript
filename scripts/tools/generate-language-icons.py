#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later

"""
Generates minimal extension-badge SVG file icons, PNG language icons, and
TypeScript badge metadata for all ModelScript languages.
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

REPO_ROOT = Path(__file__).resolve().parents[2]
LANGUAGES_DIR = REPO_ROOT / "languages"
FILE_ICONS_DIR = REPO_ROOT / "apps" / "web" / "public" / "file-icons"
BADGE_DATA_TS = REPO_ROOT / "packages" / "editor" / "src" / "workbench" / "util" / "language-badge-data.ts"
MODELSCRIPT_SVG = LANGUAGES_DIR / "modelscript" / "assets" / "icon.svg"

FONT_CANDIDATES = [
    "/usr/share/fonts/opentype/inter/Inter-ExtraBold.otf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
]

# Base palette matching packages/editor/src/workbench/util/language-icons.tsx
ICON_PALETTE: dict[str, tuple[str, str]] = {
    "modelica": ("#E11D48", "#FB7185"),
    "modelscript": ("#0891B2", "#22D3EE"),
    "sysml2": ("#6366F1", "#818CF8"),
    "ampl": ("#D97706", "#FBBF24"),
    "ontology": ("#9333EA", "#C084FC"),
    "spice": ("#16A34A", "#4ADE80"),
    "power": ("#D97706", "#FBBF24"),
    "fluid": ("#2563EB", "#60A5FA"),
    "control": ("#0D9488", "#2DD4BF"),
    "robotics": ("#E11D48", "#FB7185"),
    "step": ("#0284C7", "#38BDF8"),
    "scad": ("#CA8A04", "#FACC15"),
    "usd": ("#059669", "#34D399"),
    "bio": ("#059669", "#34D399"),
    "code": ("#2563EB", "#60A5FA"),
    "data": ("#059669", "#34D399"),
    "markdown": ("#64748B", "#94A3B8"),
    "default": ("#64748B", "#94A3B8"),
}

# Language -> domain icon key mapping
LANGUAGE_TO_ICON_KEY: dict[str, str] = {
    "modelica": "modelica",
    "modelscript": "modelscript",
    "sysml2": "sysml2",
    "magicdraw": "sysml2",
    "ssp": "sysml2",
    "reqif": "sysml2",
    "oscal": "sysml2",
    "automationml": "sysml2",
    "ampl": "ampl",
    "gams": "ampl",
    "mps": "ampl",
    "cplex-lp": "ampl",
    "owl2": "ontology",
    "sparql": "ontology",
    "sbol": "ontology",
    "spice": "spice",
    "atopile": "spice",
    "kicad": "spice",
    "verilog-a": "spice",
    "ibis": "spice",
    "touchstone": "spice",
    "vhdl": "spice",
    "verilog": "spice",
    "edif": "spice",
    "gdsii": "spice",
    "cif": "spice",
    "gerber": "spice",
    "jedec": "spice",
    "ihex": "spice",
    "srec": "spice",
    "pscad": "power",
    "psse": "power",
    "cgmes": "power",
    "opendss": "power",
    "powerfactory": "power",
    "pslf": "power",
    "ocpp": "power",
    "openadr": "power",
    "matpower": "power",
    "comtrade": "power",
    "scl": "power",
    "atp": "power",
    "dnp3": "power",
    "oneliner": "power",
    "sel": "power",
    "c37118": "power",
    "cyme": "power",
    "gridlabd": "power",
    "iec104": "power",
    "plscadd": "power",
    "powerworld": "power",
    "pypsa": "power",
    "rtds": "power",
    "ieee-cdf": "power",
    "optical": "power",
    "ran": "power",
    "fiber": "power",
    "nec2": "power",
    "olga": "fluid",
    "lps": "fluid",
    "aspen": "fluid",
    "eclipse": "fluid",
    "las": "fluid",
    "epanet": "fluid",
    "swmm": "fluid",
    "relap5": "fluid",
    "energyplus": "fluid",
    "hec-ras": "fluid",
    "tough": "fluid",
    "modflow": "fluid",
    "landgem": "fluid",
    "hec-hms": "fluid",
    "waterml": "fluid",
    "asm": "fluid",
    "cfd": "fluid",
    "trnsys": "fluid",
    "doe2": "fluid",
    "hec1": "fluid",
    "hec2": "fluid",
    "mcnp": "fluid",
    "melcor": "fluid",
    "scale": "fluid",
    "sinda": "fluid",
    "trasys": "fluid",
    "endf6": "fluid",
    "plot3d": "fluid",
    "simulink": "control",
    "twentysim": "control",
    "easy5": "control",
    "jsbsim": "control",
    "rocets": "control",
    "ccsds": "control",
    "plcopen": "control",
    "acsl": "control",
    "csmp": "control",
    "dynamo": "control",
    "esl": "control",
    "gpss": "control",
    "simscript": "control",
    "slam": "control",
    "lustre": "control",
    "esterel": "control",
    "sdl": "control",
    "datcom": "control",
    "cea": "control",
    "arinc429": "control",
    "nmea0183": "control",
    "rinex": "control",
    "irig106": "control",
    "adams": "robotics",
    "simpack": "robotics",
    "gensys": "robotics",
    "gtsuite": "robotics",
    "sima": "robotics",
    "urdf": "robotics",
    "opendrive": "robotics",
    "openscenario": "robotics",
    "autosar": "robotics",
    "gtfs": "robotics",
    "opensim": "robotics",
    "febio": "robotics",
    "lsdyna": "robotics",
    "apdl": "robotics",
    "fea": "robotics",
    "step": "step",
    "qif": "step",
    "iges": "step",
    "dxf": "step",
    "gcode": "step",
    "apt": "step",
    "stl": "step",
    "obj": "step",
    "three-mf": "step",
    "scad": "scad",
    "usd": "usd",
    "sbml": "bio",
    "antimony": "bio",
    "cantera": "bio",
    "smiles": "bio",
    "nmtran": "bio",
    "mlxtran": "bio",
    "nmodl": "bio",
    "bngl": "bio",
    "sedml": "bio",
    "pdb": "bio",
    "genbank": "bio",
    "gproms": "bio",
    "phreeqc": "bio",
    "chemkin": "bio",
    "molfile": "bio",
    "gaussian": "bio",
    "dicom-rt": "bio",
    "cellml": "bio",
    "nifti": "bio",
    "topas": "bio",
    "igtl": "bio",
    "jcamp-dx": "bio",
    "iucr-cif": "bio",
    "c": "code",
    "fortran": "code",
    "asn1": "code",
    "csv": "data",
    "netcdf": "data",
    "nasa-cdf": "data",
    "grib": "data",
    "bufr": "data",
    "usgs-dem": "data",
    "hdf4": "data",
    "segy": "data",
    "fits": "data",
}

# Explicit primary colors from apps/api/src/util/language-icons.ts where specified
COLOR_OVERRIDES: dict[str, tuple[str, str]] = {
    "epanet": ("#0284c7", "#38bdf8"),
    "opendss": ("#059669", "#34d399"),
    "pscad": ("#dc2626", "#f87171"),
    "simulink": ("#0284c7", "#38bdf8"),
    "spice": ("#ea580c", "#fb923c"),
    "urdf": ("#7c3aed", "#a78bfa"),
    "sbml": ("#16a34a", "#4ade80"),
    "reqif": ("#0d9488", "#2dd4bf"),
    "autosar": ("#4f46e5", "#818cf8"),
    "plcopen": ("#0369a1", "#38bdf8"),
    "verilog-a": ("#b45309", "#fbbf24"),
    "fortran": ("#6d28d9", "#a78bfa"),
    "gensys": ("#15803d", "#4ade80"),
    "simpack": ("#1e40af", "#60a5fa"),
    "gtsuite": ("#9a3412", "#fb923c"),
    "easy5": ("#1d4ed8", "#60a5fa"),
    "relap5": ("#991b1b", "#f87171"),
    "aspen": ("#047857", "#34d399"),
    "energyplus": ("#15803d", "#4ade80"),
    "qif": ("#0284c7", "#38bdf8"),
    "oscal": ("#7c3aed", "#a78bfa"),
    "automationml": ("#0d9488", "#2dd4bf"),
    "psse": ("#b45309", "#fbbf24"),
    "swmm": ("#0891b2", "#22d3ee"),
    "hec-ras": ("#0284c7", "#38bdf8"),
    "modflow": ("#0d9488", "#2dd4bf"),
    "landgem": ("#15803d", "#4ade80"),
    "gtfs": ("#e11d48", "#fb7185"),
    "openadr": ("#d97706", "#fbbf24"),
    "cantera": ("#dc2626", "#f87171"),
    "smiles": ("#059669", "#34d399"),
    "sbol": ("#16a34a", "#4ade80"),
    "bngl": ("#0d9488", "#2dd4bf"),
    "sedml": ("#4f46e5", "#818cf8"),
    "antimony": ("#16a34a", "#4ade80"),
    "ampl": ("#ea580c", "#fb923c"),
}

CANONICAL_EXT_OVERRIDES: dict[str, str] = {
    "modelica": "MO",
    "modelscript": "MSX",
    "sysml2": "SYSML",
    "step": "STEP",
    "scad": "SCAD",
    "ssp": "SSP",
    "cfd": "SU2",
    "fea": "INP",
    "owl2": "OWL",
    "csv": "CSV",
    "c": "C",
    "spice": "SP",
    "pscad": "PSCX",
    "psse": "RAW",
    "epanet": "INP",
    "simulink": "SLX",
    "sbml": "SBML",
    "urdf": "URDF",
    "ampl": "MOD",
    "usd": "USD",
    "fortran": "F90",
    "touchstone": "S2P",
}

EXPLICIT_FILE_EXTENSIONS: dict[str, list[str]] = {
    "modelica": [".mo"],
    "touchstone": [".s2p", ".s1p", ".s3p", ".s4p", ".snp"],
}

DOMAIN_CLUSTER_ALIASES: dict[str, tuple[str, str]] = {
    "bio": ("BIO", ICON_PALETTE["bio"][0]),
    "code": ("CODE", ICON_PALETTE["code"][0]),
    "control": ("CTRL", ICON_PALETTE["control"][0]),
    "data": ("DATA", ICON_PALETTE["data"][0]),
    "fluid": ("FLOW", ICON_PALETTE["fluid"][0]),
    "ontology": ("OWL", ICON_PALETTE["ontology"][0]),
    "power": ("PWR", ICON_PALETTE["power"][0]),
    "robotics": ("BOT", ICON_PALETTE["robotics"][0]),
    "markdown": ("MD", ICON_PALETTE["markdown"][0]),
    "default": ("FILE", ICON_PALETTE["default"][0]),
}


def parse_file_extensions(lang: str) -> list[str]:
    if lang in EXPLICIT_FILE_EXTENSIONS:
        return EXPLICIT_FILE_EXTENSIONS[lang]
    lang_ts = LANGUAGES_DIR / lang / "src" / "language.ts"
    if not lang_ts.exists():
        return []
    text = lang_ts.read_text(encoding="utf-8")
    m = re.search(r"fileExtensions\s*:\s*\[([^\]]+)\]", text)
    if not m:
        return []
    matches = re.findall(r'"([^"]+)"|\'([^\']+)\'', m.group(1))
    return [a or b for a, b in matches]


def compute_ext_label(lang: str, extensions: list[str]) -> str:
    if lang in CANONICAL_EXT_OVERRIDES:
        return CANONICAL_EXT_OVERRIDES[lang]
    cleaned = [ext.lstrip(".").upper() for ext in extensions if ext.lstrip(".")]
    if not cleaned:
        return lang.replace("-", "").upper()[:5]
    primary = cleaned[0]
    if len(primary) <= 5:
        return primary
    for candidate in cleaned[1:]:
        if len(candidate) <= 5:
            return candidate
    return primary[:5]


def font_size_for_ext(ext: str) -> str:
    length = len(ext)
    if length <= 1:
        return "7.5"
    if length == 2:
        return "6.8"
    if length == 3:
        return "5.4"
    if length == 4:
        return "4.4"
    return "3.7"


def make_badge_svg(ext: str, fill_color: str) -> str:
    fs = font_size_for_ext(ext)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">\n'
        f'  <rect x="0.75" y="2.25" width="14.5" height="11.5" rx="2.5" fill="{fill_color}"/>\n'
        f'  <text x="8" y="8.2" text-anchor="middle" dominant-baseline="central" '
        f'font-family="ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, \'Segoe UI\', sans-serif" '
        f'font-weight="700" font-size="{fs}" fill="#ffffff">{ext}</text>\n'
        f"</svg>\n"
    )


def make_modelscript_24_svg(fill_color: str) -> str:
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none">\n'
        f'  <rect x="1.5" y="3.5" width="21" height="17" rx="3.75" fill="{fill_color}"/>\n'
        f'  <text x="12" y="12.3" text-anchor="middle" dominant-baseline="central" '
        f'font-family="ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, \'Segoe UI\', sans-serif" '
        f'font-weight="700" font-size="7.8" fill="#ffffff">MSX</text>\n'
        f"</svg>\n"
    )


def hex_to_rgba(hex_color: str, alpha: int = 255) -> tuple[int, int, int, int]:
    h = hex_color.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), alpha)


def load_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for candidate in FONT_CANDIDATES:
        if os.path.exists(candidate):
            return ImageFont.truetype(candidate, size)
    return ImageFont.load_default()


def render_badge_png(ext: str, fill_hex: str, border_hex: str | None, out_path: Path) -> None:
    # Render at 2x (456x300) and downsample to 228x150 for crisp anti-aliased edges and text
    scale = 2
    width, height = 228 * scale, 150 * scale
    img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    pad = 8 * scale
    rect_box = [pad, pad, width - pad, height - pad]
    radius = 24 * scale
    fill_rgba = hex_to_rgba(fill_hex)
    if border_hex:
        draw.rounded_rectangle(
            rect_box,
            radius=radius,
            fill=fill_rgba,
            outline=hex_to_rgba(border_hex),
            width=4 * scale,
        )
    else:
        draw.rounded_rectangle(rect_box, radius=radius, fill=fill_rgba)

    # Size text dynamically to fit comfortably inside the padded rectangle
    max_text_width = (width - 2 * pad) * 0.78
    max_text_height = (height - 2 * pad) * 0.62
    font_px = 76 * scale
    font = load_font(font_px)
    while font_px > 20:
        font = load_font(font_px)
        bbox = draw.textbbox((0, 0), ext, font=font, anchor="mm")
        tw = bbox[2] - bbox[0]
        th = bbox[3] - bbox[1]
        if tw <= max_text_width and th <= max_text_height:
            break
        font_px -= 2

    draw.text((width // 2, height // 2), ext, fill=(255, 255, 255, 255), font=font, anchor="mm")
    final_img = img.resize((228, 150), Image.Resampling.LANCZOS)
    final_img.save(out_path, format="PNG")


def get_lang_colors(lang: str) -> tuple[str, str]:
    if lang in COLOR_OVERRIDES:
        return COLOR_OVERRIDES[lang]
    key = LANGUAGE_TO_ICON_KEY.get(lang, "default")
    return ICON_PALETTE.get(key, ICON_PALETTE["default"])


def main() -> None:
    FILE_ICONS_DIR.mkdir(parents=True, exist_ok=True)
    lang_dirs = sorted(p.name for p in LANGUAGES_DIR.iterdir() if p.is_dir())

    badge_entries: dict[str, tuple[str, str, str, list[str]]] = {}
    png_count = 0
    svg_count = 0

    for lang in lang_dirs:
        extensions = parse_file_extensions(lang)
        ext_label = compute_ext_label(lang, extensions)
        light_color, dark_color = get_lang_colors(lang)
        badge_entries[lang] = (ext_label, light_color, dark_color, extensions)

        svg_path = FILE_ICONS_DIR / f"{lang}.svg"
        svg_path.write_text(make_badge_svg(ext_label, light_color), encoding="utf-8")
        svg_count += 1

        assets_dir = LANGUAGES_DIR / lang / "assets"
        light_png = assets_dir / "icon-light.png"
        dark_png = assets_dir / "icon-dark.png"
        if light_png.exists() or dark_png.exists():
            render_badge_png(ext_label, light_color, None, light_png)
            render_badge_png(ext_label, light_color, dark_color, dark_png)
            png_count += 2

    # Regenerate modelscript/assets/icon.svg
    if MODELSCRIPT_SVG.parent.exists():
        ms_light, _ = get_lang_colors("modelscript")
        MODELSCRIPT_SVG.write_text(make_modelscript_24_svg(ms_light), encoding="utf-8")

    # Generate default, markdown, and legacy domain-cluster alias SVGs
    for alias, (alias_ext, alias_color) in DOMAIN_CLUSTER_ALIASES.items():
        if alias in badge_entries:
            continue
        (FILE_ICONS_DIR / f"{alias}.svg").write_text(make_badge_svg(alias_ext, alias_color), encoding="utf-8")
        svg_count += 1

    # Emit TypeScript metadata module for packages/editor
    lines = [
        "// SPDX-License-Identifier: AGPL-3.0-or-later",
        "",
        "// Auto-generated by scripts/tools/generate-language-icons.py. Do not edit manually.",
        "",
        "export interface LanguageBadgeEntry {",
        "  ext: string;",
        "  light: string;",
        "  dark: string;",
        "}",
        "",
        "export const LANGUAGE_BADGE_DATA: Record<string, LanguageBadgeEntry> = {",
    ]
    for lang, (ext_label, light_color, dark_color, _) in badge_entries.items():
        key_expr = f'"{lang}"' if "-" in lang else lang
        lines.append(f'  {key_expr}: {{ ext: "{ext_label}", light: "{light_color}", dark: "{dark_color}" }},')
    lines.append("};")
    lines.append("")
    BADGE_DATA_TS.write_text("\n".join(lines), encoding="utf-8")

    print(f"Generated {svg_count} SVG file icons, {png_count} PNG language icons, and {BADGE_DATA_TS.relative_to(REPO_ROOT)}.")


if __name__ == "__main__":
    main()
