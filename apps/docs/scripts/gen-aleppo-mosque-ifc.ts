// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Deterministic Multi-Domain High-Detail IFC4 BIM Generator:
 *   The Great Mosque of Aleppo (Al-Jami' al-Kabir) & 45 m Seljuk Minaret
 *
 * Synthetic LOD 350 architectural, structural, & full MEP heritage-reconstruction BIM
 * based on published UNESCO / Archnet site proportions (~105.0 m x 77.7 m courtyard
 * complex with 45.0 m NW hollow-core square Seljuk minaret & subterranean cistern).
 *
 * Models all 6 AEC/MEP Engineering Domains across 4 Storeys:
 *  1. Architecture (`arch`): Limestone ashlar masonry, two-tone basalt `ablaq` bands,
 *     multi-void pointed-arch `riwaq` arcades (`IFCARBITRARYPROFILEDEFWITHVOIDS`),
 *     carved Mihrab niche, cedarwood Minbar pulpit, Maqam Zakariyya screen, 12 rows of
 *     woven prayer carpets, hollow-core 45 m minaret with internal spiral staircase,
 *     flared `muqarnas` corbels (`IFCEXTRUDEDAREASOLIDTAPERED`), & revolved ribbed lead
 *     domes (`IFCREVOLVEDAREASOLID`).
 *  2. Structural & Seismic (`struct`): Sub-grade stepped strip footings & minaret
 *     seismic caisson mat (`IFCFOOTING`), 65 mapped octagonal columns (`IFCMAPPEDITEM`),
 *     post-tensioned stainless steel ring tie-beams (`IFCBEAM`), 316L collar/gusset
 *     anchor plates (`IFCPLATE`), & 4 vertical minaret post-tensioning tendons (`IFCMEMBER`).
 *  3. HVAC & Heritage Climate (`hvac`): Subterranean heat-recovery chiller (`IFCCHILLER`),
 *     plate heat exchanger (`IFCHEATEXCHANGER`), ultrasonic humidifier (`IFCHUMIDIFIER`),
 *     supply/return fans (`IFCFAN`), galvanized ductwork (`IFCDUCTSEGMENT`/`IFCDUCTFITTING`),
 *     fire dampers (`IFCDAMPER`), & 10 archival/Haram displacement diffusers (`IFCAIRTERMINAL`).
 *  4. Plumbing, Cistern & Ablution (`plumbing`): Subterranean rainwater harvesting cistern
 *     (`IFCTANK`), duplex bronze booster pumps (`IFCPUMP`), sand filters (`IFCFILTER`),
 *     isolation valves (`IFCVALVE`), copper supply & greywater mains (`IFCPIPESEGMENT`),
 *     8 brass Midha'a ablution taps (`IFCSANITARYTERMINAL`), & courtyard/roof storm drains
 *     (`IFCWASTETERMINAL`).
 *  5. Electrical, Solar Microgrid & Lighting (`elec`): 18 concealed rooftop solar PV modules
 *     (`IFCSOLARDEVICE`), 120 kWh LiFePO4 battery bank (`IFCELECTRICFLOWSTORAGEDEVICE`),
 *     isolation transformer (`IFCTRANSFORMER`), 400V ATS switchboard (`IFCELECTRICDISTRIBUTIONBOARD`),
 *     SPD (`IFCPROTECTIVEDEVICE`), junction boxes (`IFCJUNCTIONBOX`), perimeter cable trays
 *     (`IFCCABLECARRIERSEGMENT`), minaret riser cables (`IFCCABLESEGMENT`), 18 suspended circular
 *     brass Haram chandeliers, 22 bronze riwaq lanterns, & minaret floodlights (`IFCLIGHTFIXTURE`).
 *  6. Fire Suppression & Conservation IoT (`fire`): Fine water-mist headers, 14 brass pendant
 *     mist sprinklers (`IFCFIRESUPPRESSIONTERMINAL`), alarm strobes (`IFCALARM`), & 8 wireless
 *     manuscript microclimate temp/RH sensors + DDC controller (`IFCSENSOR`, `IFCCONTROLLER`).
 *
 * Includes 6 semantic `IFCDISTRIBUTIONSYSTEM` networks (`IFCRELASSIGNSTOGROUP`), port
 * connectivity (`IFCDISTRIBUTIONPORT` + `IFCRELCONNECTSPORTS`), 6 coupled RC thermal zones,
 * and the 3 intentional pre-audit defects (`Haram_SideDoor` 0.76 m width, unrated
 * `Archive_FirePartition`, and `SteelTieBeam_B102` vs `ConservationDuct_D101` 3D clash).
 *
 * Usage:
 *   npx tsx apps/docs/scripts/gen-aleppo-mosque-ifc.ts
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const OUT_PATH = path.resolve(
  "apps/docs/docs/blog/posts/2026-12-13-open-source-ifc-scad-qif-syria-reconstruction/files/aleppo_great_mosque.ifc",
);

const IFC_GUID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$";

function ifcGuid(seed: string): string {
  const hash = crypto.createHash("sha256").update(seed).digest();
  let out = "";
  for (let i = 0; i < 22; i++) {
    const byte = hash[i % hash.length]!;
    const prev = hash[(i + 7) % hash.length]!;
    out += IFC_GUID_CHARS[(byte ^ prev) & 63];
  }
  return out;
}

function fmt(n: number): string {
  const rounded = Math.abs(n) < 1e-9 ? 0 : Number(n.toFixed(4));
  const s = rounded.toString();
  return s.includes(".") ? s : `${s}.`;
}

class IfcBuilder {
  private nextId = 1;
  readonly lines: string[] = [];
  private readonly usedGuids = new Set<string>();

  readonly dirX: number;
  readonly dirY: number;
  readonly dirZ: number;
  readonly dirNegY: number;
  readonly origin0: number;
  readonly worldCtx: number;
  readonly bodySubCtx: number;
  readonly axis1Y: number;

  private readonly rectProfileCache = new Map<string, number>();
  private readonly circleProfileCache = new Map<string, number>();
  private readonly boxRepCache = new Map<string, number>();

  constructor() {
    this.origin0 = this.add(`IFCCARTESIANPOINT((0.,0.,0.))`);
    this.dirX = this.add(`IFCDIRECTION((1.,0.,0.))`);
    this.dirY = this.add(`IFCDIRECTION((0.,1.,0.))`);
    this.dirZ = this.add(`IFCDIRECTION((0.,0.,1.))`);
    this.dirNegY = this.add(`IFCDIRECTION((0.,-1.,0.))`);
    const origin2d = this.add(`IFCCARTESIANPOINT((0.,0.))`);
    this.axis1Y = this.add(`IFCAXIS1PLACEMENT(${this.ref(origin2d)},${this.ref(this.dirY)})`);

    const worldOrigin = this.add(`IFCAXIS2PLACEMENT3D(${this.ref(this.origin0)},$,$)`);
    this.worldCtx = this.add(`IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,${this.ref(worldOrigin)},$)`);
    this.bodySubCtx = this.add(
      `IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,${this.ref(this.worldCtx)},$,.MODEL_VIEW.,$)`,
    );
  }

  ref(id: number): string {
    return `#${id}`;
  }

  guid(tag: string): string {
    let candidate = ifcGuid(tag);
    let bump = 0;
    while (this.usedGuids.has(candidate)) {
      bump += 1;
      candidate = ifcGuid(`${tag}#${bump}`);
    }
    this.usedGuids.add(candidate);
    return candidate;
  }

  add(entityText: string): number {
    const id = this.nextId++;
    this.lines.push(`#${id}=${entityText};`);
    return id;
  }

  point3(x: number, y: number, z: number): number {
    return this.add(`IFCCARTESIANPOINT((${fmt(x)},${fmt(y)},${fmt(z)}))`);
  }

  point2(x: number, y: number): number {
    return this.add(`IFCCARTESIANPOINT((${fmt(x)},${fmt(y)}))`);
  }

  placement3(x: number, y: number, z: number, axisRef?: number, refDir?: number): number {
    const pt = this.point3(x, y, z);
    return this.add(
      `IFCAXIS2PLACEMENT3D(${this.ref(pt)},${axisRef ? this.ref(axisRef) : "$"},${refDir ? this.ref(refDir) : "$"})`,
    );
  }

  localPlacement(
    relTo: number | undefined,
    x: number,
    y: number,
    z: number,
    axisRef?: number,
    refDir?: number,
  ): number {
    const ax = this.placement3(x, y, z, axisRef, refDir);
    return this.add(`IFCLOCALPLACEMENT(${relTo ? this.ref(relTo) : "$"},${this.ref(ax)})`);
  }

  rectProfile(dx: number, dy: number): number {
    const key = `${fmt(dx)}x${fmt(dy)}`;
    const cached = this.rectProfileCache.get(key);
    if (cached !== undefined) return cached;
    const center = this.point2(dx * 0.5, dy * 0.5);
    const pl = this.add(`IFCAXIS2PLACEMENT2D(${this.ref(center)},$)`);
    const id = this.add(`IFCRECTANGLEPROFILEDEF(.AREA.,$,${this.ref(pl)},${fmt(dx)},${fmt(dy)})`);
    this.rectProfileCache.set(key, id);
    return id;
  }

  centeredRectProfile(dx: number, dy: number): number {
    const pl = this.add(`IFCAXIS2PLACEMENT2D(${this.ref(this.point2(0, 0))},$)`);
    return this.add(`IFCRECTANGLEPROFILEDEF(.AREA.,$,${this.ref(pl)},${fmt(dx)},${fmt(dy)})`);
  }

  circleProfile(radius: number): number {
    const key = fmt(radius);
    const cached = this.circleProfileCache.get(key);
    if (cached !== undefined) return cached;
    const pl = this.add(`IFCAXIS2PLACEMENT2D(${this.ref(this.point2(0, 0))},$)`);
    const id = this.add(`IFCCIRCLEPROFILEDEF(.AREA.,$,${this.ref(pl)},${fmt(radius)})`);
    this.circleProfileCache.set(key, id);
    return id;
  }

  polyline2D(pts: Array<[number, number]>): number {
    const ptRefs = pts.map(([px, py]) => this.ref(this.point2(px, py)));
    if (pts.length > 0) ptRefs.push(ptRefs[0]!);
    return this.add(`IFCPOLYLINE((${ptRefs.join(",")}))`);
  }

  /** Creates (or reuses when `reuse = true`) a corner-anchored box `[0..dx, 0..dy, 0..dz]`. */
  boxRep(dx: number, dy: number, dz: number, reuse = false): number {
    const key = `${fmt(dx)}:${fmt(dy)}:${fmt(dz)}`;
    if (reuse) {
      const hit = this.boxRepCache.get(key);
      if (hit !== undefined) return hit;
    }
    const prof = this.rectProfile(dx, dy);
    const solidPos = this.placement3(0, 0, 0);
    const solid = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(prof)},${this.ref(solidPos)},${this.ref(this.dirZ)},${fmt(dz)})`,
    );
    const rep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(solid)}))`,
    );
    const shape = this.add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${this.ref(rep)}))`);
    if (reuse) this.boxRepCache.set(key, shape);
    return shape;
  }

  /** Creates a vertical cylinder centered at local `(0,0)` rising `[0..height]`. */
  cylinderRep(radius: number, height: number): number {
    const prof = this.circleProfile(radius);
    const solid = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(prof)},${this.ref(this.placement3(0, 0, 0))},${this.ref(this.dirZ)},${fmt(height)})`,
    );
    const rep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(solid)}))`,
    );
    return this.add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${this.ref(rep)}))`);
  }

  /** Creates a horizontal cylinder extruded along `+X` or `+Y` for realistic round pipes. */
  horizontalPipeRep(axis: "X" | "Y", radius: number, length: number): number {
    const prof = this.circleProfile(radius);
    const solidPos =
      axis === "X"
        ? this.placement3(0, 0, 0, this.dirX, this.dirY)
        : this.placement3(0, length, 0, this.dirNegY, this.dirX);
    const solid = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(prof)},${this.ref(solidPos)},${this.ref(this.dirZ)},${fmt(length)})`,
    );
    const rep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(solid)}))`,
    );
    return this.add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${this.ref(rep)}))`);
  }

  taperedBoxRep(bx: number, by: number, tx: number, ty: number, dz: number): number {
    const bot = this.centeredRectProfile(bx, by);
    const top = this.centeredRectProfile(tx, ty);
    const solidPos = this.placement3(0, 0, 0);
    const solid = this.add(
      `IFCEXTRUDEDAREASOLIDTAPERED(${this.ref(bot)},${this.ref(solidPos)},${this.ref(this.dirZ)},${fmt(dz)},${this.ref(top)},$)`,
    );
    const rep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(solid)}))`,
    );
    return this.add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${this.ref(rep)}))`);
  }

  /**
   * Hollow square shaft `[ -outerSize/2 .. +outerSize/2 ]` with a circular inner stairwell void
   * (`innerRadius`) so internal spiral stairs, newel column, tendons & cables sit clash-free inside!
   */
  hollowSquareShaftRep(outerSize: number, innerRadius: number, height: number): number {
    const h = outerSize * 0.5;
    // Outer loop CCW
    const outerCurve = this.polyline2D([
      [-h, -h],
      [h, -h],
      [h, h],
      [-h, h],
    ]);
    // Inner circular stairwell loop CW (offset by half-segment so +X ray never grazes a vertex)
    const holePts: Array<[number, number]> = [];
    const segs = 16;
    for (let i = 0; i < segs; i++) {
      const a = -(2 * Math.PI * i) / segs + Math.PI / segs;
      holePts.push([innerRadius * Math.cos(a), innerRadius * Math.sin(a)]);
    }
    const holeCurve = this.polyline2D(holePts);
    const prof = this.add(
      `IFCARBITRARYPROFILEDEFWITHVOIDS(.AREA.,'HollowMinaretShaft',${this.ref(outerCurve)},(${this.ref(holeCurve)}))`,
    );
    const solid = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(prof)},${this.ref(this.placement3(0, 0, 0))},${this.ref(this.dirZ)},${fmt(height)})`,
    );
    const rep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(solid)}))`,
    );
    return this.add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${this.ref(rep)}))`);
  }

  pointedArchWallRep(
    axis: "X" | "Y",
    length: number,
    thickness: number,
    height: number,
    arches: Array<{ cx: number; width: number; impostZ: number; apexZ: number }>,
  ): number {
    const outerCurve = this.polyline2D([
      [0, 0],
      [length, 0],
      [length, height],
      [0, height],
    ]);

    const holeCurves: string[] = [];
    for (const arch of arches) {
      const halfW = arch.width * 0.5;
      const xL = arch.cx - halfW;
      const xR = arch.cx + halfW;
      const imp = arch.impostZ;
      const apex = arch.apexZ;
      const rise = apex - imp;
      const cwPts: Array<[number, number]> = [
        [xL, 0.0],
        [xL, imp],
        [xL + halfW * 0.14, imp + rise * 0.36],
        [xL + halfW * 0.42, imp + rise * 0.68],
        [xL + halfW * 0.72, imp + rise * 0.89],
        [arch.cx, apex],
        [xR - halfW * 0.72, imp + rise * 0.89],
        [xR - halfW * 0.42, imp + rise * 0.68],
        [xR - halfW * 0.14, imp + rise * 0.36],
        [xR, imp],
        [xR, 0.0],
      ];
      holeCurves.push(this.ref(this.polyline2D(cwPts)));
    }

    const prof = this.add(
      `IFCARBITRARYPROFILEDEFWITHVOIDS(.AREA.,'PointedArchWall',${this.ref(outerCurve)},(${holeCurves.join(",")}))`,
    );
    const solidPos =
      axis === "X"
        ? this.placement3(0, thickness, 0, this.dirNegY, this.dirX)
        : this.placement3(0, 0, 0, this.dirX, this.dirY);
    const solid = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(prof)},${this.ref(solidPos)},${this.ref(this.dirZ)},${fmt(thickness)})`,
    );
    const rep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(solid)}))`,
    );
    return this.add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${this.ref(rep)}))`);
  }

  revolvedProfileRep(profileRZ: Array<[number, number]>): number {
    const curve = this.polyline2D(profileRZ);
    const prof = this.add(`IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,'RevolvedProfile',${this.ref(curve)})`);
    const solidPos = this.placement3(0, 0, 0, this.dirNegY, this.dirX);
    const solid = this.add(
      `IFCREVOLVEDAREASOLID(${this.ref(prof)},${this.ref(solidPos)},${this.ref(this.axis1Y)},6.2831853)`,
    );
    const rep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(solid)}))`,
    );
    return this.add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${this.ref(rep)}))`);
  }

  polygonPrismRep(sides: number, radius: number, height: number): number {
    const pts: Array<[number, number]> = [];
    for (let i = 0; i < sides; i++) {
      const a = (2 * Math.PI * i) / sides + Math.PI / sides;
      pts.push([radius * Math.cos(a), radius * Math.sin(a)]);
    }
    const curve = this.polyline2D(pts);
    const prof = this.add(`IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,$,${this.ref(curve)})`);
    const solid = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(prof)},${this.ref(this.placement3(0, 0, 0))},${this.ref(this.dirZ)},${fmt(height)})`,
    );
    const rep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(solid)}))`,
    );
    return this.add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${this.ref(rep)}))`);
  }

  /** Hollow octagonal ring (e.g., Ottoman brass chandelier ring or fountain curb). */
  hollowPolygonPrismRep(sides: number, outerR: number, innerR: number, height: number): number {
    const outerPts: Array<[number, number]> = [];
    const innerPts: Array<[number, number]> = [];
    for (let i = 0; i < sides; i++) {
      const a = (2 * Math.PI * i) / sides + Math.PI / sides;
      outerPts.push([outerR * Math.cos(a), outerR * Math.sin(a)]);
      const b = -(2 * Math.PI * i) / sides + Math.PI / sides;
      innerPts.push([innerR * Math.cos(b), innerR * Math.sin(b)]);
    }
    const prof = this.add(
      `IFCARBITRARYPROFILEDEFWITHVOIDS(.AREA.,'HollowRing',${this.ref(this.polyline2D(outerPts))},(${this.ref(this.polyline2D(innerPts))}))`,
    );
    const solid = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(prof)},${this.ref(this.placement3(0, 0, 0))},${this.ref(this.dirZ)},${fmt(height)})`,
    );
    const rep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(solid)}))`,
    );
    return this.add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${this.ref(rep)}))`);
  }

  createMappedColumnRepMap(shaftRadius: number, totalHeight: number): number {
    const plinthH = Math.min(0.42, totalHeight * 0.11);
    const capH = Math.min(0.46, totalHeight * 0.12);
    const shaftH = Math.max(0.5, totalHeight - plinthH - capH);

    const plinthProf = this.centeredRectProfile(shaftRadius * 2.45, shaftRadius * 2.45);
    const plinthSolid = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(plinthProf)},${this.ref(this.placement3(0, 0, 0))},${this.ref(this.dirZ)},${fmt(plinthH)})`,
    );

    const octPts: Array<[number, number]> = [];
    for (let i = 0; i < 8; i++) {
      const a = (Math.PI * 2 * i) / 8 + Math.PI / 8;
      octPts.push([shaftRadius * Math.cos(a), shaftRadius * Math.sin(a)]);
    }
    const octProf = this.add(`IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,$,${this.ref(this.polyline2D(octPts))})`);
    const shaftSolid = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(octProf)},${this.ref(this.placement3(0, 0, plinthH))},${this.ref(this.dirZ)},${fmt(shaftH)})`,
    );

    const capBot = this.centeredRectProfile(shaftRadius * 1.85, shaftRadius * 1.85);
    const capTop = this.centeredRectProfile(shaftRadius * 2.55, shaftRadius * 2.55);
    const capSolid = this.add(
      `IFCEXTRUDEDAREASOLIDTAPERED(${this.ref(capBot)},${this.ref(this.placement3(0, 0, plinthH + shaftH))},${this.ref(this.dirZ)},${fmt(capH)},${this.ref(capTop)},$)`,
    );

    const shapeRep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(plinthSolid)},${this.ref(shaftSolid)},${this.ref(capSolid)}))`,
    );
    return this.add(`IFCREPRESENTATIONMAP(${this.ref(this.placement3(0, 0, 0))},${this.ref(shapeRep)})`);
  }

  /** Shared mapped Ottoman circular brass chandelier (suspension rod + dual brass tiers). */
  createMappedChandelierRepMap(outerRadius: number, dropHeight: number): number {
    const ringPtsOuter: Array<[number, number]> = [];
    const ringPtsInner: Array<[number, number]> = [];
    for (let i = 0; i < 12; i++) {
      const a = (2 * Math.PI * i) / 12;
      ringPtsOuter.push([outerRadius * Math.cos(a), outerRadius * Math.sin(a)]);
      const b = -(2 * Math.PI * i) / 12;
      ringPtsInner.push([(outerRadius - 0.12) * Math.cos(b), (outerRadius - 0.12) * Math.sin(b)]);
    }
    const ringProf = this.add(
      `IFCARBITRARYPROFILEDEFWITHVOIDS(.AREA.,'ChandelierRing',${this.ref(this.polyline2D(ringPtsOuter))},(${this.ref(this.polyline2D(ringPtsInner))}))`,
    );
    const lowerRing = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(ringProf)},${this.ref(this.placement3(0, 0, 0))},${this.ref(this.dirZ)},0.16)`,
    );
    const crownCup = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(this.circleProfile(outerRadius * 0.36))},${this.ref(this.placement3(0, 0, 0.42))},${this.ref(this.dirZ)},0.12)`,
    );
    const rod = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(this.circleProfile(0.04))},${this.ref(this.placement3(0, 0, 0.16))},${this.ref(this.dirZ)},${fmt(dropHeight)})`,
    );
    const shapeRep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(lowerRing)},${this.ref(crownCup)},${this.ref(rod)}))`,
    );
    return this.add(`IFCREPRESENTATIONMAP(${this.ref(this.placement3(0, 0, 0))},${this.ref(shapeRep)})`);
  }

  /** Shared mapped bronze arcade pendant lantern. */
  createMappedLanternRepMap(dropHeight: number): number {
    const octPts: Array<[number, number]> = [];
    for (let i = 0; i < 8; i++) {
      const a = (2 * Math.PI * i) / 8;
      octPts.push([0.22 * Math.cos(a), 0.22 * Math.sin(a)]);
    }
    const bodyProf = this.add(`IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,$,${this.ref(this.polyline2D(octPts))})`);
    const body = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(bodyProf)},${this.ref(this.placement3(0, 0, 0))},${this.ref(this.dirZ)},0.44)`,
    );
    const chain = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(this.circleProfile(0.025))},${this.ref(this.placement3(0, 0, 0.44))},${this.ref(this.dirZ)},${fmt(dropHeight)})`,
    );
    const shapeRep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(body)},${this.ref(chain)}))`,
    );
    return this.add(`IFCREPRESENTATIONMAP(${this.ref(this.placement3(0, 0, 0))},${this.ref(shapeRep)})`);
  }

  /** Shared mapped tilted monocrystalline rooftop solar PV panel. */
  createMappedSolarPanelRepMap(): number {
    const frame = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(this.rectProfile(1.95, 1.12))},${this.ref(this.placement3(0, 0, 0.18))},${this.ref(this.dirZ)},0.06)`,
    );
    const legA = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(this.rectProfile(0.08, 0.95))},${this.ref(this.placement3(0.2, 0.08, 0))},${this.ref(this.dirZ)},0.18)`,
    );
    const legB = this.add(
      `IFCEXTRUDEDAREASOLID(${this.ref(this.rectProfile(0.08, 0.95))},${this.ref(this.placement3(1.65, 0.08, 0))},${this.ref(this.dirZ)},0.18)`,
    );
    const shapeRep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','SweptSolid',(${this.ref(frame)},${this.ref(legA)},${this.ref(legB)}))`,
    );
    return this.add(`IFCREPRESENTATIONMAP(${this.ref(this.placement3(0, 0, 0))},${this.ref(shapeRep)})`);
  }

  mappedRep(repMapId: number): number {
    const xform = this.add(`IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,${this.ref(this.origin0)},1.,$)`);
    const item = this.add(`IFCMAPPEDITEM(${this.ref(repMapId)},${this.ref(xform)})`);
    const rep = this.add(
      `IFCSHAPEREPRESENTATION(${this.ref(this.bodySubCtx)},'Body','MappedRepresentation',(${this.ref(item)}))`,
    );
    return this.add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${this.ref(rep)}))`);
  }

  attachPsetProps(
    productId: number,
    psetName: string,
    props: Array<{ name: string; valueExpr: string }>,
    seed: string,
  ): void {
    const propRefs = props.map((p) => this.ref(this.add(`IFCPROPERTYSINGLEVALUE('${p.name}',$,${p.valueExpr},$)`)));
    const psetId = this.add(`IFCPROPERTYSET('${this.guid(seed + ":pset")}',$,'${psetName}',$,(${propRefs.join(",")}))`);
    this.add(
      `IFCRELDEFINESBYPROPERTIES('${this.guid(seed + ":rel")}',$,$,$,(${this.ref(productId)}),${this.ref(psetId)})`,
    );
  }

  attachSpaceQuantities(spaceId: number, areaM2: number, heightM: number, seed: string): void {
    const qArea = this.add(`IFCQUANTITYAREA('NetFloorArea',$,$,${fmt(areaM2)},$)`);
    const qVol = this.add(`IFCQUANTITYVOLUME('GrossVolume',$,$,${fmt(areaM2 * heightM)},$)`);
    const qHeight = this.add(`IFCQUANTITYLENGTH('Height',$,$,${fmt(heightM)},$)`);
    const qset = this.add(
      `IFCELEMENTQUANTITY('${this.guid(seed + ":qset")}',$,'Qto_SpaceBaseQuantities',$,$,(${this.ref(qArea)},${this.ref(qVol)},${this.ref(qHeight)}))`,
    );
    this.add(
      `IFCRELDEFINESBYPROPERTIES('${this.guid(seed + ":qrel")}',$,$,$,(${this.ref(spaceId)}),${this.ref(qset)})`,
    );
  }

  /** Connects two MEP distribution elements with semantic `IFCDISTRIBUTIONPORT` + `IFCRELCONNECTSPORTS`. */
  connectMepPorts(sourceElemId: number, sinkElemId: number, systemEnum: string, seed: string): void {
    const pOut = this.add(
      `IFCDISTRIBUTIONPORT('${this.guid(`port:out:${seed}`)}',$,'Out_${seed}',$,$,$,$,.SOURCE.,$,.${systemEnum}.)`,
    );
    const pIn = this.add(
      `IFCDISTRIBUTIONPORT('${this.guid(`port:in:${seed}`)}',$,'In_${seed}',$,$,$,$,.SINK.,$,.${systemEnum}.)`,
    );
    this.add(
      `IFCRELCONNECTSPORTTOELEMENT('${this.guid(`p2e:out:${seed}`)}',$,$,$,${this.ref(pOut)},${this.ref(sourceElemId)})`,
    );
    this.add(
      `IFCRELCONNECTSPORTTOELEMENT('${this.guid(`p2e:in:${seed}`)}',$,$,$,${this.ref(pIn)},${this.ref(sinkElemId)})`,
    );
    this.add(`IFCRELCONNECTSPORTS('${this.guid(`pconn:${seed}`)}',$,$,$,${this.ref(pOut)},${this.ref(pIn)},$)`);
  }

  finishHeaderFooter(): string {
    const timestamp = "2026-12-13T09:00:00";
    return [
      "ISO-10303-21;",
      "HEADER;",
      "FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');",
      `FILE_NAME('aleppo_great_mosque.ifc','${timestamp}',('ModelScript Heritage & MEP BIM Group'),('Open Reconstruction Studio - Aleppo Initiative'),'ModelScript IFC4 Multi-Domain Parametric Generator','ModelScript 1.0','LOD 350 Multi-Discipline Heritage + Structural + HVAC + Plumbing + Electrical + Fire BIM');`,
      "FILE_SCHEMA(('IFC4'));",
      "ENDSEC;",
      "DATA;",
      ...this.lines,
      "ENDSEC;",
      "END-ISO-10303-21;",
      "",
    ].join("\n");
  }
}

function buildDomeProfile(baseR: number, height: number, drumHeight = 0.0): Array<[number, number]> {
  const pts: Array<[number, number]> = [[0, 0]];
  pts.push([baseR, 0]);
  if (drumHeight > 0.01) pts.push([baseR, drumHeight]);
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const angle = t * Math.PI * 0.5;
    const r = baseR * Math.pow(Math.cos(angle), 0.88);
    const z = drumHeight + height * Math.sin(angle);
    if (i === steps) pts.push([0, drumHeight + height]);
    else pts.push([Math.max(0.05, r), z]);
  }
  return pts;
}

type StoreyKey = -1 | 0 | 1 | 2;

function generateAleppoMosqueIfc(): { stepText: string; stats: Record<string, number> } {
  const b = new IfcBuilder();

  const lenUnit = b.add(`IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.)`);
  const areaUnit = b.add(`IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.)`);
  const volUnit = b.add(`IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.)`);
  const angleUnit = b.add(`IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.)`);
  const unitAssign = b.add(
    `IFCUNITASSIGNMENT((${b.ref(lenUnit)},${b.ref(areaUnit)},${b.ref(volUnit)},${b.ref(angleUnit)}))`,
  );

  const projectId = b.add(
    `IFCPROJECT('${b.guid("project")}',$,'Great Mosque of Aleppo (Al-Jami al-Kabir)','Multi-Domain LOD 350 Heritage, Seismic, HVAC, Plumbing, Solar Microgrid & Fire BIM',$,$,$,(${b.ref(b.worldCtx)}),${b.ref(unitAssign)})`,
  );
  const sitePl = b.localPlacement(undefined, 0, 0, 0);
  const siteId = b.add(
    `IFCSITE('${b.guid("site")}',$,'Aleppo Old City Heritage Parcel',$,$,${b.ref(sitePl)},$,$,.ELEMENT.,(36,11,57),(37,9,25),379.,$,$)`,
  );
  const bldgPl = b.localPlacement(sitePl, 0, 0, 0);
  const bldgId = b.add(
    `IFCBUILDING('${b.guid("building")}',$,'Al-Jami al-Kabir Multi-Domain Ensemble',$,$,${b.ref(bldgPl)},$,$,.ELEMENT.,$,$,$)`,
  );

  // 4 Storeys (including Subterranean Vaulted Cistern & Foundations at -3.8m)
  const storeyB1Pl = b.localPlacement(bldgPl, 0, 0, -3.8);
  const storeyB1Id = b.add(
    `IFCBUILDINGSTOREY('${b.guid("storeyB1")}',$,'Level -01 - Subterranean Cistern, Plant & Foundations',$,$,${b.ref(storeyB1Pl)},$,$,.ELEMENT.,-3.8)`,
  );
  const storey0Pl = b.localPlacement(bldgPl, 0, 0, 0);
  const storey0Id = b.add(
    `IFCBUILDINGSTOREY('${b.guid("storey0")}',$,'Level 00 - Sahn Courtyard & Haram',$,$,${b.ref(storey0Pl)},$,$,.ELEMENT.,0.)`,
  );
  const storey1Pl = b.localPlacement(bldgPl, 0, 0, 4.5);
  const storey1Id = b.add(
    `IFCBUILDINGSTOREY('${b.guid("storey1")}',$,'Level 01 - Roof Domes, Solar Microgrid & HVAC Truss',$,$,${b.ref(storey1Pl)},$,$,.ELEMENT.,4.5)`,
  );
  const storey2Pl = b.localPlacement(bldgPl, 0, 0, 24.0);
  const storey2Id = b.add(
    `IFCBUILDINGSTOREY('${b.guid("storey2")}',$,'Level 02 - 45m Seljuk Minaret Upper Tiers & Tendons',$,$,${b.ref(storey2Pl)},$,$,.ELEMENT.,24.0)`,
  );

  b.add(`IFCRELAGGREGATES('${b.guid("agg-proj-site")}',$,$,$,${b.ref(projectId)},(${b.ref(siteId)}))`);
  b.add(`IFCRELAGGREGATES('${b.guid("agg-site-bldg")}',$,$,$,${b.ref(siteId)},(${b.ref(bldgId)}))`);
  b.add(
    `IFCRELAGGREGATES('${b.guid("agg-bldg-storeys")}',$,$,$,${b.ref(bldgId)},(${b.ref(storeyB1Id)},${b.ref(storey0Id)},${b.ref(storey1Id)},${b.ref(storey2Id)}))`,
  );

  const sB1Items: number[] = [];
  const s0Items: number[] = [];
  const s1Items: number[] = [];
  const s2Items: number[] = [];

  const hvacSysElems: number[] = [];
  const plumbWaterSysElems: number[] = [];
  const plumbStormSysElems: number[] = [];
  const elecPowerSysElems: number[] = [];
  const elecLightSysElems: number[] = [];
  const fireSysElems: number[] = [];

  const counts: Record<string, number> = {
    arch: 0,
    struct: 0,
    hvac: 0,
    plumbing: 0,
    elec: 0,
    fire: 0,
    spaces: 0,
  };

  function storeyTarget(storey: StoreyKey): { pl: number; items: number[] } {
    if (storey === -1) return { pl: storeyB1Pl, items: sB1Items };
    if (storey === 0) return { pl: storey0Pl, items: s0Items };
    if (storey === 1) return { pl: storey1Pl, items: s1Items };
    return { pl: storey2Pl, items: s2Items };
  }

  function addProduct(
    storey: StoreyKey,
    ifcType: string,
    name: string,
    x: number,
    y: number,
    zRel: number,
    repId: number,
    domain: "arch" | "struct" | "hvac" | "plumbing" | "elec" | "fire",
    predefinedType = "$",
    desc = "$",
  ): number {
    const { pl: parentPl, items } = storeyTarget(storey);
    const pl = b.localPlacement(parentPl, x, y, zRel);
    const descExpr = desc === "$" ? "$" : `'${desc}'`;
    const id = b.add(
      `${ifcType}('${b.guid(`${ifcType}:${name}:${items.length}`)}',$,'${name}',${descExpr},$,${b.ref(pl)},${b.ref(repId)},$,${predefinedType})`,
    );
    items.push(id);
    counts[domain] = (counts[domain] ?? 0) + 1;
    return id;
  }

  function addWall(
    storey: StoreyKey,
    name: string,
    x: number,
    y: number,
    zRel: number,
    repId: number,
    opts?: { skipCommonPset?: boolean; isExternal?: boolean; fireRating?: string; uValue?: number },
  ): number {
    const id = addProduct(storey, "IFCWALL", name, x, y, zRel, repId, "arch", ".STANDARD.");
    if (!opts?.skipCommonPset) {
      b.attachPsetProps(
        id,
        "Pset_WallCommon",
        [
          { name: "IsExternal", valueExpr: `IFCBOOLEAN(.${opts?.isExternal === false ? "F" : "T"}.)` },
          { name: "ThermalTransmittance", valueExpr: `IFCREAL(${fmt(opts?.uValue ?? 0.34)})` },
          { name: "FireRating", valueExpr: `IFCLABEL('${opts?.fireRating ?? "2 hr"}')` },
        ],
        `pset:wall:${name}:${id}`,
      );
    }
    return id;
  }

  function addSlab(storey: StoreyKey, name: string, x: number, y: number, zRel: number, repId: number): number {
    return addProduct(storey, "IFCSLAB", name, x, y, zRel, repId, "arch", ".FLOOR.");
  }

  function addColumn(storey: StoreyKey, name: string, x: number, y: number, zRel: number, repId: number): number {
    return addProduct(storey, "IFCCOLUMN", name, x, y, zRel, repId, "struct", ".COLUMN.");
  }

  function addRoof(storey: StoreyKey, name: string, x: number, y: number, zRel: number, repId: number): number {
    return addProduct(storey, "IFCROOF", name, x, y, zRel, repId, "arch", ".DOME_ROOF.");
  }

  function addDoor(
    name: string,
    x: number,
    y: number,
    zRel: number,
    widthM: number,
    depthM: number,
    heightM: number,
    alongY = false,
    isExternal = true,
  ): number {
    const dx = alongY ? depthM : widthM;
    const dy = alongY ? widthM : depthM;
    const pl = b.localPlacement(storey0Pl, x, y, zRel);
    const rep = b.boxRep(dx, dy, heightM, true);
    const id = b.add(
      `IFCDOOR('${b.guid(`door:${name}`)}',$,'${name}',$,$,${b.ref(pl)},${b.ref(rep)},$,${fmt(heightM)},${fmt(widthM)},.DOOR.,$,$)`,
    );
    s0Items.push(id);
    counts.arch += 1;
    b.attachPsetProps(
      id,
      "Pset_DoorCommon",
      [
        { name: "IsExternal", valueExpr: `IFCBOOLEAN(.${isExternal ? "T" : "F"}.)` },
        { name: "FireRating", valueExpr: `IFCLABEL('1 hr')` },
        { name: "ThermalTransmittance", valueExpr: `IFCREAL(1.65)` },
      ],
      `pset:door:${name}:${id}`,
    );
    return id;
  }

  function addWindow(
    storey: StoreyKey,
    name: string,
    x: number,
    y: number,
    zRel: number,
    dx: number,
    dy: number,
    dz: number,
  ): number {
    const { pl: parentPl, items } = storeyTarget(storey);
    const pl = b.localPlacement(parentPl, x, y, zRel);
    const rep = b.boxRep(dx, dy, dz, true);
    const id = b.add(
      `IFCWINDOW('${b.guid(`win:${name}:${items.length}`)}',$,'${name}',$,$,${b.ref(pl)},${b.ref(rep)},$,${fmt(dz)},${fmt(Math.max(dx, dy))},.WINDOW.,$,$)`,
    );
    items.push(id);
    counts.arch += 1;
    b.attachPsetProps(
      id,
      "Pset_WindowCommon",
      [
        { name: "IsExternal", valueExpr: `IFCBOOLEAN(.T.)` },
        { name: "ThermalTransmittance", valueExpr: `IFCREAL(1.55)` },
      ],
      `pset:win:${name}:${id}`,
    );
    return id;
  }

  function linkOpeningFill(hostWallId: number, fillId: number, seed: string): void {
    const openId = b.add(
      `IFCOPENINGELEMENT('${b.guid(`open:${seed}`)}',$,'Opening_${seed}',$,$,${b.ref(b.localPlacement(storey0Pl, 0, 0, 0))},$,$)`,
    );
    b.add(`IFCRELVOIDSELEMENT('${b.guid(`void:${seed}`)}',$,$,$,${b.ref(hostWallId)},${b.ref(openId)})`);
    b.add(`IFCRELFILLSELEMENT('${b.guid(`fill:${seed}`)}',$,$,$,${b.ref(openId)},${b.ref(fillId)})`);
  }

  // =========================================================================
  // 0. LEVEL -01 (-3.8m): SUBTERRANEAN FOUNDATIONS, RAINWATER CISTERN & PLANT
  // =========================================================================
  // Stepped stone/concrete strip footings & deep minaret seismic caisson mat (`Z_world: -2.2 .. -0.9m`, clear of Z=-0.52 plinth)
  addProduct(
    -1,
    "IFCFOOTING",
    "Footing_SouthQibla_Strip",
    -0.2,
    -0.2,
    1.6,
    b.boxRep(105.4, 2.0, 0.85),
    "struct",
    ".STRIP_FOOTING.",
  );
  addProduct(
    -1,
    "IFCFOOTING",
    "Footing_WestEnclosure_Strip",
    -0.2,
    2.0,
    1.6,
    b.boxRep(1.8, 66.2, 0.85),
    "struct",
    ".STRIP_FOOTING.",
  );
  addProduct(
    -1,
    "IFCFOOTING",
    "Footing_EastEnclosure_Strip",
    103.4,
    2.0,
    1.6,
    b.boxRep(1.8, 74.0, 0.85),
    "struct",
    ".STRIP_FOOTING.",
  );
  addProduct(
    -1,
    "IFCFOOTING",
    "Footing_NorthEnclosure_Strip",
    13.0,
    76.1,
    1.6,
    b.boxRep(90.2, 1.8, 0.85),
    "struct",
    ".STRIP_FOOTING.",
  );
  addProduct(
    -1,
    "IFCFOOTING",
    "Footing_HaramColonnade_South",
    5.2,
    7.1,
    1.7,
    b.boxRep(79.0, 1.5, 0.75),
    "struct",
    ".STRIP_FOOTING.",
  );
  addProduct(
    -1,
    "IFCFOOTING",
    "Footing_HaramColonnade_North",
    5.2,
    14.1,
    1.7,
    b.boxRep(79.0, 1.5, 0.75),
    "struct",
    ".STRIP_FOOTING.",
  );
  addProduct(
    -1,
    "IFCFOOTING",
    "Minaret_Seismic_CaissonMat",
    3.4,
    67.6,
    0.8,
    b.boxRep(8.4, 8.4, 1.75),
    "struct",
    ".PAD_FOOTING.",
  );

  // Historic Subterranean Rainwater Cistern (`X: 20..34, Y: 38..47`) + Duplex Booster Pumps + Filters
  const cisternTankId = addProduct(
    -1,
    "IFCTANK",
    "Cistern_Rainwater_VaultTank",
    20.0,
    38.0,
    0.1,
    b.boxRep(14.0, 9.0, 1.35),
    "plumbing",
    ".STORAGE.",
    "180 m3 Subterranean Rainwater & Ablution Harvesting Cistern",
  );
  plumbWaterSysElems.push(cisternTankId);
  // Translucent water reserve slab resting 0.04m above tank shell (`zRel = 1.49` -> `Z_world = -2.31..-1.76m`)
  addSlab(-1, "Cistern_Reserve_WaterPool", 20.4, 38.4, 1.49, b.boxRep(13.2, 8.2, 0.55));

  const pump1Id = addProduct(
    -1,
    "IFCPUMP",
    "Plumb_BoosterPump_P1",
    35.2,
    39.5,
    0.2,
    b.cylinderRep(0.45, 0.95),
    "plumbing",
    ".CIRCULATOR.",
  );
  const pump2Id = addProduct(
    -1,
    "IFCPUMP",
    "Plumb_BoosterPump_P2",
    35.2,
    42.2,
    0.2,
    b.cylinderRep(0.45, 0.95),
    "plumbing",
    ".CIRCULATOR.",
  );
  const filter1Id = addProduct(
    -1,
    "IFCFILTER",
    "Plumb_SandFilter_F1",
    37.2,
    39.5,
    0.2,
    b.cylinderRep(0.55, 1.45),
    "plumbing",
    ".WATERFILTER.",
  );
  const filter2Id = addProduct(
    -1,
    "IFCFILTER",
    "Plumb_SandFilter_F2",
    37.2,
    42.2,
    0.2,
    b.cylinderRep(0.55, 1.45),
    "plumbing",
    ".WATERFILTER.",
  );
  const mainValveId = addProduct(
    -1,
    "IFCVALVE",
    "Plumb_CisternIsolation_V1",
    39.0,
    40.8,
    2.35,
    b.boxRep(0.45, 0.45, 0.45, true),
    "plumbing",
    ".ISOLATING.",
  );
  // Overhead sub-courtyard copper distribution mains (`zRel = 2.38 >= 2.1m` clear headroom inside Level -01 service gallery!)
  const midhaaFeedPipeId = addProduct(
    -1,
    "IFCPIPESEGMENT",
    "Plumb_CopperMain_MidhaaFeed",
    39.6,
    45.6,
    2.4,
    b.horizontalPipeRep("X", 0.09, 29.0),
    "plumbing",
    ".RIGIDSEGMENT.",
  );
  const stormHeaderPipeId = addProduct(
    -1,
    "IFCPIPESEGMENT",
    "Plumb_StormHarvest_HeaderMain",
    20.0,
    51.0,
    2.4,
    b.horizontalPipeRep("X", 0.12, 68.0),
    "plumbing",
    ".RIGIDSEGMENT.",
  );
  const greywaterReturnId = addProduct(
    -1,
    "IFCPIPESEGMENT",
    "Plumb_Greywater_FilterReturn",
    43.5,
    26.0,
    2.68,
    b.horizontalPipeRep("Y", 0.1, 24.5),
    "plumbing",
    ".RIGIDSEGMENT.",
  );
  plumbWaterSysElems.push(pump1Id, pump2Id, filter1Id, filter2Id, mainValveId, midhaaFeedPipeId);
  plumbStormSysElems.push(stormHeaderPipeId, greywaterReturnId);
  b.connectMepPorts(cisternTankId, pump1Id, "DOMESTICCOLDWATER", "cistern-p1");
  b.connectMepPorts(pump1Id, filter1Id, "DOMESTICCOLDWATER", "p1-f1");
  b.connectMepPorts(filter1Id, mainValveId, "DOMESTICCOLDWATER", "f1-v1");
  b.connectMepPorts(mainValveId, midhaaFeedPipeId, "DOMESTICCOLDWATER", "v1-feed");

  // Subterranean East Conservation HVAC Chiller & Air-Handling Vault (`X: 88..101, Y: 4..18`)
  const chillerId = addProduct(
    -1,
    "IFCCHILLER",
    "HVAC_Heritage_Chiller_CH1",
    88.5,
    4.5,
    0.2,
    b.boxRep(3.6, 1.8, 1.85),
    "hvac",
    ".WATERCOOLED.",
    "High-COP Magnetic-Bearing Heat-Recovery Chiller",
  );
  const hxId = addProduct(
    -1,
    "IFCHEATEXCHANGER",
    "HVAC_PlateExchanger_HX1",
    93.0,
    4.8,
    0.2,
    b.boxRep(1.5, 1.1, 1.55),
    "hvac",
    ".PLATE.",
  );
  const humidifierId = addProduct(
    -1,
    "IFCHUMIDIFIER",
    "HVAC_Archive_Humidifier_HM1",
    95.4,
    4.8,
    0.2,
    b.boxRep(1.3, 1.0, 1.35),
    "hvac",
    ".ADIABATICULTRASONIC.",
  );
  const supplyFanId = addProduct(
    -1,
    "IFCFAN",
    "HVAC_ArchiveSupplyFan_SF1",
    88.8,
    9.2,
    0.2,
    b.boxRep(2.2, 1.6, 1.65),
    "hvac",
    ".CENTRIFUGALFORWARDCURVED.",
  );
  const returnFanId = addProduct(
    -1,
    "IFCFAN",
    "HVAC_HaramReturnFan_RF1",
    92.2,
    9.2,
    0.2,
    b.boxRep(2.2, 1.6, 1.65),
    "hvac",
    ".CENTRIFUGALBACKWARDINCLINED.",
  );
  const plantDuctHeaderId = addProduct(
    -1,
    "IFCDUCTSEGMENT",
    "HVAC_Subterranean_SupplyHeader",
    88.8,
    11.2,
    2.42,
    b.boxRep(11.5, 0.65, 0.45),
    "hvac",
    ".RIGIDSEGMENT.",
  );
  hvacSysElems.push(chillerId, hxId, humidifierId, supplyFanId, returnFanId, plantDuctHeaderId);
  b.connectMepPorts(chillerId, hxId, "CHILLEDWATER", "ch1-hx1");
  b.connectMepPorts(supplyFanId, humidifierId, "AIRCONDITIONING", "sf1-hm1");
  b.connectMepPorts(humidifierId, plantDuctHeaderId, "AIRCONDITIONING", "hm1-hdr");

  // =========================================================================
  // 1. LEVEL 00 (0.0m): COURTYARD (SAHN) PAVING & BASALT GEOMETRIC INLAYS
  // =========================================================================
  addSlab(0, "Plinth_Limestone_Foundation", -0.4, -0.4, -0.52, b.boxRep(105.8, 78.5, 0.5));
  addSlab(0, "Courtyard_Sahn_MarbleBase", 0.0, 0.0, 0.0, b.boxRep(105.0, 77.7, 0.14));

  addSlab(0, "Courtyard_BasaltBand_NorthWalk", 10.5, 65.5, 0.16, b.boxRep(84.0, 1.35, 0.03));
  addSlab(0, "Courtyard_BasaltBand_SouthWalk", 10.5, 24.5, 0.16, b.boxRep(84.0, 1.35, 0.03));
  addSlab(0, "Courtyard_BasaltBand_WestWalk", 10.5, 26.0, 0.16, b.boxRep(1.35, 39.35, 0.03));
  addSlab(0, "Courtyard_BasaltBand_EastWalk", 93.15, 26.0, 0.16, b.boxRep(1.35, 39.35, 0.03));
  addSlab(0, "Courtyard_BasaltBand_AxisSouth", 51.6, 26.0, 0.16, b.boxRep(1.8, 14.5, 0.03));
  addSlab(0, "Courtyard_BasaltBand_AxisNorth", 51.6, 51.5, 0.16, b.boxRep(1.8, 13.8, 0.03));
  addSlab(0, "Courtyard_BasaltBand_CrossWest", 12.0, 45.2, 0.16, b.boxRep(26.0, 1.5, 0.03));
  addSlab(0, "Courtyard_BasaltBand_CrossEast", 74.0, 45.2, 0.16, b.boxRep(19.0, 1.5, 0.03));
  addSlab(0, "Courtyard_BasaltBand_CenterMedallion", 54.0, 46.0, 0.16, b.polygonPrismRep(8, 3.6, 0.03));
  addSlab(0, "Courtyard_Marble_CenterMedallionInner", 54.0, 46.0, 0.195, b.polygonPrismRep(8, 2.3, 0.025));

  // 6 Courtyard Bronze & Limestone Storm Drains (`Plumbing`)
  for (const [di, [dx, dy]] of [
    [18.0, 32.0],
    [18.0, 58.0],
    [54.0, 32.0],
    [54.0, 58.0],
    [86.0, 32.0],
    [86.0, 58.0],
  ].entries()) {
    const drainId = addProduct(
      0,
      "IFCWASTETERMINAL",
      `Courtyard_StormDrain_${di}`,
      dx,
      dy,
      0.16,
      b.boxRep(0.55, 0.55, 0.05, true),
      "plumbing",
      ".FLOORDRAIN.",
    );
    plumbStormSysElems.push(drainId);
  }

  // =========================================================================
  // 2. PERIMETER ENCLOSURE WALLS, ABLAQ PORTALS & SHADED RIWAQ BENCHES
  // =========================================================================
  const wallBaseZ = 0.16;
  const perimH = 8.2;

  addWall(0, "Haram_Qibla_SouthWall", 0.0, 0.0, wallBaseZ, b.boxRep(105.0, 1.45, 11.45));
  addWall(0, "Haram_Mihrab_ExteriorBastion", 49.0, -1.25, wallBaseZ, b.boxRep(7.0, 1.22, 11.8));
  addWall(0, "Haram_Qibla_BasaltBandW", 0.0, -0.18, 5.6, b.boxRep(48.95, 0.15, 0.42));
  addWall(0, "Haram_Qibla_BasaltBandE", 56.05, -0.18, 5.6, b.boxRep(48.95, 0.15, 0.42));

  // Interior Carved Recessed Mihrab Arch Surround + Flanking Marble Colonnettes (`Y = 1.48 .. 1.92`)
  addWall(
    0,
    "Haram_Mihrab_InnerArchSurround",
    50.4,
    1.48,
    wallBaseZ,
    b.pointedArchWallRep("X", 4.2, 0.42, 6.2, [{ cx: 2.1, width: 2.2, impostZ: 2.9, apexZ: 4.8 }]),
    { isExternal: false, fireRating: "2 hr" },
  );
  addWall(0, "Haram_Mihrab_BasaltFrameCap", 50.3, 1.48, 6.4, b.boxRep(4.4, 0.46, 0.35), { isExternal: false });

  // Carved Cedarwood Minbar Pulpit (`X: 55.2..56.5, Y: 1.55..5.65`) & Maqam Zakariyya Shrine (`X: 41.5..45.5, Y: 1.55..4.15`)
  addProduct(
    0,
    "IFCFURNITURE",
    "Haram_Cedar_MinbarStairBase",
    55.2,
    1.55,
    wallBaseZ,
    b.boxRep(1.25, 4.1, 2.4),
    "arch",
    "$",
  );
  addProduct(
    0,
    "IFCFURNITURE",
    "Haram_Cedar_MinbarPulpitCanopy",
    55.15,
    1.55,
    2.58,
    b.boxRep(1.35, 1.35, 2.15),
    "arch",
    "$",
  );
  addProduct(
    0,
    "IFCFURNITURE",
    "Haram_Brass_MinbarFinialCone",
    55.82,
    2.22,
    4.75,
    b.revolvedProfileRep([
      [0, 0],
      [0.48, 0],
      [0.18, 0.65],
      [0, 1.15],
    ]),
    "arch",
    "$",
  );

  addProduct(
    0,
    "IFCFURNITURE",
    "Haram_Zakariyya_ScreenEnclosure",
    41.5,
    1.55,
    wallBaseZ,
    b.boxRep(4.2, 2.6, 3.4),
    "arch",
    "$",
  );
  addProduct(
    0,
    "IFCFURNITURE",
    "Haram_Zakariyya_BrassGrilleFront",
    41.6,
    4.18,
    wallBaseZ,
    b.boxRep(4.0, 0.08, 2.8),
    "arch",
    "$",
  );

  // Woven Crimson Geometric Prayer Carpet Runner Rows spanning the 3 Haram aisles
  // Front 2 Qibla rows split cleanly around Maqam Zakariyya (X:41.5..45.7) & Cedar Minbar (X:55.2..56.5)
  for (const [ri, cy] of [2.6, 4.3, 5.8, 9.0, 10.6, 12.2, 16.0, 17.6, 19.1].entries()) {
    if (cy < 5.0) {
      addProduct(
        0,
        "IFCFURNITURE",
        `Haram_PrayerCarpet_Row_${ri}W`,
        10.0,
        cy,
        wallBaseZ,
        b.boxRep(30.8, 1.25, 0.025, true),
        "arch",
        "$",
      );
      addProduct(
        0,
        "IFCFURNITURE",
        `Haram_PrayerCarpet_Row_${ri}E`,
        57.2,
        cy,
        wallBaseZ,
        b.boxRep(26.8, 1.25, 0.025, true),
        "arch",
        "$",
      );
    } else {
      addProduct(
        0,
        "IFCFURNITURE",
        `Haram_PrayerCarpet_Row_${ri}`,
        10.0,
        cy,
        wallBaseZ,
        b.boxRep(74.0, 1.25, 0.025, true),
        "arch",
        "$",
      );
    }
  }

  const westWallId = addWall(
    0,
    "Enclosure_West_StreetWall",
    0.0,
    1.48,
    wallBaseZ,
    b.pointedArchWallRep("Y", 74.97, 1.2, perimH, [{ cx: 37.3, width: 3.4, impostZ: 3.2, apexZ: 5.8 }]),
  );
  const westDoorId = addDoor("West_Portal_CedarGate", 0.35, 37.08, wallBaseZ, 3.3, 0.32, 4.4, true, true);
  linkOpeningFill(westWallId, westDoorId, "west-door");

  const eastWallId = addWall(
    0,
    "Enclosure_East_StreetWall",
    103.8,
    1.48,
    wallBaseZ,
    b.pointedArchWallRep("Y", 74.97, 1.2, perimH, [
      { cx: 10.7, width: 1.5, impostZ: 2.35, apexZ: 3.25 },
      { cx: 43.5, width: 3.4, impostZ: 3.2, apexZ: 5.8 },
    ]),
  );
  // Intentional narrow egress door (0.76m < 0.80m ADA minimum)
  const narrowDoorId = addDoor("Haram_SideDoor", 104.22, 11.8, wallBaseZ, 0.76, 0.28, 2.25, true, true);
  const eastPortalId = addDoor("East_Portal_CedarGate", 104.12, 43.3, wallBaseZ, 3.3, 0.32, 4.4, true, true);
  linkOpeningFill(eastWallId, narrowDoorId, "east-side-door");
  linkOpeningFill(eastWallId, eastPortalId, "east-portal");

  const northWallId = addWall(
    0,
    "Enclosure_North_StreetWall",
    12.5,
    76.5,
    wallBaseZ,
    b.pointedArchWallRep("X", 92.5, 1.2, perimH, [{ cx: 40.0, width: 3.6, impostZ: 3.4, apexZ: 6.0 }]),
  );
  const northDoorId = addDoor("North_Portal_CedarGate", 50.7, 76.85, wallBaseZ, 3.5, 0.32, 4.4, false, true);
  linkOpeningFill(northWallId, northDoorId, "north-door");

  addWall(0, "Enclosure_West_BasaltCornice", -0.08, 1.48, 8.38, b.boxRep(1.36, 74.97, 0.42));
  addWall(0, "Enclosure_East_BasaltCornice", 103.72, 1.48, 8.38, b.boxRep(1.36, 74.97, 0.42));
  addWall(0, "Enclosure_North_BasaltCornice", 12.5, 76.48, 8.38, b.boxRep(92.5, 1.32, 0.42));

  // Shaded Riwaq Limestone Perimeter Benches
  addProduct(
    0,
    "IFCFURNITURE",
    "Riwaq_Limestone_BenchNorthW",
    15.0,
    75.55,
    wallBaseZ,
    b.boxRep(34.0, 0.65, 0.48),
    "arch",
    "$",
  );
  addProduct(
    0,
    "IFCFURNITURE",
    "Riwaq_Limestone_BenchNorthE",
    56.0,
    75.55,
    wallBaseZ,
    b.boxRep(38.0, 0.65, 0.48),
    "arch",
    "$",
  );
  addProduct(
    0,
    "IFCFURNITURE",
    "Riwaq_Limestone_BenchWestS",
    1.3,
    24.0,
    wallBaseZ,
    b.boxRep(0.65, 11.5, 0.48),
    "arch",
    "$",
  );
  addProduct(
    0,
    "IFCFURNITURE",
    "Riwaq_Limestone_BenchWestN",
    1.3,
    42.5,
    wallBaseZ,
    b.boxRep(0.65, 22.0, 0.48),
    "arch",
    "$",
  );

  // =========================================================================
  // 3. THREE-SIDED RIWAQ POINTED-ARCH COLONNADES + CABLE TRAYS + LANTERNS
  // =========================================================================
  const riwaqColMap = b.createMappedColumnRepMap(0.32, 4.0);
  const haramColMap = b.createMappedColumnRepMap(0.42, 6.2);
  const chandelierMap = b.createMappedChandelierRepMap(1.15, 2.1);
  const lanternMap = b.createMappedLanternRepMap(1.55);
  const solarPanelMap = b.createMappedSolarPanelRepMap();

  const northSpandrelArches = Array.from({ length: 14 }, (_, i) => ({
    cx: 3.0 + i * 6.0,
    width: 4.9,
    impostZ: 0.0,
    apexZ: 1.95,
  }));
  addWall(
    0,
    "Riwaq_North_PointedArcade",
    12.6,
    69.0,
    4.18,
    b.pointedArchWallRep("X", 84.0, 0.85, 2.7, northSpandrelArches),
  );
  addWall(0, "Riwaq_North_BasaltVoussoirBand", 12.6, 68.92, 6.9, b.boxRep(84.0, 1.0, 0.32));
  addSlab(0, "Riwaq_North_VaultRoof", 12.6, 69.0, 7.24, b.boxRep(91.0, 7.45, 0.52));
  for (let i = 0; i <= 14; i++) {
    addColumn(0, `Riwaq_North_Column_${i}`, 12.6 + i * 6.0, 69.42, wallBaseZ, b.mappedRep(riwaqColMap));
  }

  const sideSpandrelArches = Array.from({ length: 8 }, (_, i) => ({
    cx: 2.825 + i * 5.65,
    width: 4.5,
    impostZ: 0.0,
    apexZ: 1.95,
  }));
  addWall(
    0,
    "Riwaq_West_PointedArcade",
    8.4,
    22.8,
    4.18,
    b.pointedArchWallRep("Y", 45.2, 0.85, 2.7, sideSpandrelArches),
  );
  addWall(0, "Riwaq_West_BasaltVoussoirBand", 8.32, 22.8, 6.9, b.boxRep(1.0, 45.2, 0.32));
  addSlab(0, "Riwaq_West_VaultRoof", 1.25, 22.8, 7.24, b.boxRep(8.05, 45.2, 0.52));
  for (let i = 0; i <= 8; i++) {
    addColumn(0, `Riwaq_West_Column_${i}`, 8.82, 22.8 + i * 5.65, wallBaseZ, b.mappedRep(riwaqColMap));
  }

  addWall(
    0,
    "Riwaq_East_PointedArcade",
    95.8,
    22.8,
    4.18,
    b.pointedArchWallRep("Y", 45.2, 0.85, 2.7, sideSpandrelArches),
  );
  addWall(0, "Riwaq_East_BasaltVoussoirBand", 95.72, 22.8, 6.9, b.boxRep(1.0, 45.2, 0.32));
  addSlab(0, "Riwaq_East_VaultRoof", 95.8, 22.8, 7.24, b.boxRep(7.95, 45.2, 0.52));
  for (let i = 0; i <= 8; i++) {
    addColumn(0, `Riwaq_East_Column_${i}`, 96.22, 22.8 + i * 5.65, wallBaseZ, b.mappedRep(riwaqColMap));
  }

  // Concealed Overhead Perimeter Electrical Cable Trays (`Z = 6.65m` under Riwaq vaults)
  const trayNorthId = addProduct(
    0,
    "IFCCABLECARRIERSEGMENT",
    "Elec_CableTray_NorthRiwaq",
    13.5,
    72.8,
    6.65,
    b.boxRep(84.0, 0.32, 0.12),
    "elec",
    ".CABLETRAYSEGMENT.",
  );
  const trayWestId = addProduct(
    0,
    "IFCCABLECARRIERSEGMENT",
    "Elec_CableTray_WestRiwaq",
    4.6,
    23.5,
    6.65,
    b.boxRep(0.32, 44.5, 0.12),
    "elec",
    ".CABLETRAYSEGMENT.",
  );
  const trayEastId = addProduct(
    0,
    "IFCCABLECARRIERSEGMENT",
    "Elec_CableTray_EastRiwaq",
    99.8,
    20.2,
    6.65,
    b.boxRep(0.32, 48.0, 0.12),
    "elec",
    ".CABLETRAYSEGMENT.",
  );
  elecPowerSysElems.push(trayNorthId, trayWestId, trayEastId);

  // 22 Suspended Bronze Riwaq Arcade Pendant Lanterns (`Z = 5.15..7.14m` inside shaded galleries)
  for (let i = 0; i < 14; i++) {
    const lid = addProduct(
      0,
      "IFCLIGHTFIXTURE",
      `Riwaq_North_Lantern_Light_${i}`,
      15.6 + i * 6.0,
      71.8,
      5.15,
      b.mappedRep(lanternMap),
      "elec",
      ".POINTSOURCE.",
    );
    elecLightSysElems.push(lid);
  }
  for (let i = 0; i < 4; i++) {
    const lidW = addProduct(
      0,
      "IFCLIGHTFIXTURE",
      `Riwaq_West_Lantern_Light_${i}`,
      5.5,
      25.6 + i * 11.3,
      5.15,
      b.mappedRep(lanternMap),
      "elec",
      ".POINTSOURCE.",
    );
    const lidE = addProduct(
      0,
      "IFCLIGHTFIXTURE",
      `Riwaq_East_Lantern_Light_${i}`,
      98.8,
      25.6 + i * 11.3,
      5.15,
      b.mappedRep(lanternMap),
      "elec",
      ".POINTSOURCE.",
    );
    elecLightSysElems.push(lidW, lidE);
  }

  // =========================================================================
  // 4. PRAYER HALL (HARAM) + 18 OTTOMAN BRASS CHANDELIERS + DOMES
  // =========================================================================
  const haramH = 11.45;
  const haramFacadeLen = 88.2;
  const haramArches = Array.from({ length: 11 }, (_, i) => {
    const isCenter = i === 5;
    return {
      cx: 4.1 + i * 8.0,
      width: isCenter ? 5.2 : 4.4,
      impostZ: isCenter ? 4.8 : 4.4,
      apexZ: isCenter ? 8.1 : 7.0,
    };
  });
  const haramFacadeId = addWall(
    0,
    "Haram_North_PointedFacade",
    8.4,
    21.0,
    wallBaseZ,
    b.pointedArchWallRep("X", haramFacadeLen, 1.15, haramH, haramArches),
  );
  addWall(0, "Haram_North_BasaltAblaqBand", 8.4, 20.82, 8.6, b.boxRep(haramFacadeLen, 0.15, 0.45));

  const haramMainDoorId = addDoor("Haram_MainDoor", 51.3, 21.4, wallBaseZ, 2.4, 0.35, 4.4, false, true);
  const haramNorthDoorId = addDoor("Haram_EastBay_CedarDoor", 35.6, 21.4, wallBaseZ, 1.8, 0.32, 3.9, false, true);
  const haramWestDoorId = addDoor("Haram_WestBay_CedarDoor", 67.6, 21.4, wallBaseZ, 1.8, 0.32, 3.9, false, true);
  linkOpeningFill(haramFacadeId, haramMainDoorId, "haram-main");
  linkOpeningFill(haramFacadeId, haramNorthDoorId, "haram-east-bay");
  linkOpeningFill(haramFacadeId, haramWestDoorId, "haram-west-bay");
  for (let i = 0; i < 9; i++) {
    const winId = addWindow(1, `Haram_ClerestoryWindow_${i}`, 18.8 + i * 8.0, 21.4, 5.15, 1.4, 0.32, 1.6);
    linkOpeningFill(haramFacadeId, winId, `haram-clerestory-${i}`);
  }

  const intSpandrelArches = Array.from({ length: 9 }, (_, i) => ({
    cx: 4.3 + i * 8.6,
    width: 6.4,
    impostZ: 0.0,
    apexZ: 2.55,
  }));
  addWall(
    0,
    "Haram_InteriorArcade_South",
    6.0,
    7.4,
    6.38,
    b.pointedArchWallRep("X", 77.4, 0.9, 5.2, intSpandrelArches),
    {
      isExternal: false,
      fireRating: "2 hr",
    },
  );
  addWall(
    0,
    "Haram_InteriorArcade_North",
    6.0,
    14.4,
    6.38,
    b.pointedArchWallRep("X", 77.4, 0.9, 5.2, intSpandrelArches),
    {
      isExternal: false,
      fireRating: "2 hr",
    },
  );
  for (let i = 0; i <= 9; i++) {
    addColumn(0, `Haram_SouthAisle_Col_${i}`, 6.0 + i * 8.6, 7.85, wallBaseZ, b.mappedRep(haramColMap));
    addColumn(0, `Haram_NorthAisle_Col_${i}`, 6.0 + i * 8.6, 14.85, wallBaseZ, b.mappedRep(haramColMap));
  }

  // 18 Suspended Ottoman Brass Circular Mosque Chandeliers across the 3 Haram aisles (`Z = 3.8..6.06m`)
  let firstChandelierId = 0;
  for (const [ai, aisleY] of [4.4, 11.1, 17.8].entries()) {
    for (let bi = 0; bi < 6; bi++) {
      const chId = addProduct(
        0,
        "IFCLIGHTFIXTURE",
        `Haram_Brass_Chandelier_A${ai}_${bi}`,
        16.0 + bi * 12.8,
        aisleY,
        3.85,
        b.mappedRep(chandelierMap),
        "elec",
        ".CHANDELIER.",
      );
      if (!firstChandelierId) firstChandelierId = chId;
      elecLightSysElems.push(chId);
    }
  }

  // Haram Vaulted Roof Terrace, Stepped Parapet Copings & 3 Ribbed Lead Domes (`Level 01`)
  addSlab(1, "Haram_RoofTerrace_Slab", 0.0, 0.0, 7.15, b.boxRep(105.0, 22.15, 0.65));
  addWall(1, "Haram_Central_Pishtaq", 47.5, 20.85, 7.82, b.boxRep(10.0, 1.3, 1.65));
  addWall(1, "Haram_SouthParapet_Crenellation", 0.0, 0.0, 7.82, b.boxRep(105.0, 0.55, 0.85));

  // Roof Rainwater Gargoyle Scuppers (`Plumbing`)
  for (let si = 0; si < 4; si++) {
    const scupId = addProduct(
      1,
      "IFCWASTETERMINAL",
      `Roof_RainScupper_${si}`,
      18.0 + si * 23.0,
      -0.45,
      7.25,
      b.boxRep(0.35, 0.42, 0.25, true),
      "plumbing",
      ".ROOFDRAIN.",
    );
    plumbStormSysElems.push(scupId);
  }

  addWall(1, "Haram_CentralDrum_Octagon", 52.5, 11.0, 7.82, b.polygonPrismRep(8, 6.8, 3.6), { isExternal: true });
  addRoof(1, "Haram_Central_LeadDome", 52.5, 11.0, 11.44, b.revolvedProfileRep(buildDomeProfile(6.4, 6.2, 0.3)));
  addRoof(
    1,
    "Haram_Central_BrassFinial",
    52.5,
    11.0,
    17.96,
    b.revolvedProfileRep([
      [0, 0],
      [0.32, 0],
      [0.14, 0.45],
      [0.24, 0.85],
      [0.09, 1.45],
      [0, 2.1],
    ]),
  );

  for (const [tag, dx] of [
    ["West", 26.0],
    ["East", 79.0],
  ] as const) {
    addWall(1, `Haram_${tag}Drum_Octagon`, dx, 11.0, 7.82, b.polygonPrismRep(8, 4.4, 2.2));
    addRoof(1, `Haram_${tag}_LeadDome`, dx, 11.0, 10.04, b.revolvedProfileRep(buildDomeProfile(4.1, 3.9, 0.2)));
    addRoof(
      1,
      `Haram_${tag}_BrassFinial`,
      dx,
      11.0,
      14.16,
      b.revolvedProfileRep([
        [0, 0],
        [0.18, 0],
        [0.08, 0.55],
        [0, 1.2],
      ]),
    );
  }

  // =========================================================================
  // 5. COURTYARD ABLUTION PAVILION (MIDHA'A) + 8 BRASS TAPS + QUBBA PAVILION
  // =========================================================================
  addSlab(0, "Midhaa_Marble_StepsInner", 43.5, 46.0, 0.16, b.polygonPrismRep(8, 5.75, 0.16));
  addSlab(0, "Midhaa_Limestone_CurbOuter", 43.5, 46.0, 0.34, b.polygonPrismRep(8, 5.15, 0.54));
  addSlab(0, "Ablution_WaterPool", 43.5, 46.0, 0.9, b.polygonPrismRep(8, 3.7, 0.14));
  for (let i = 0; i < 8; i++) {
    const a = (2 * Math.PI * i) / 8 + Math.PI / 8;
    addColumn(
      0,
      `Midhaa_Column_${i}`,
      43.5 + 4.7 * Math.cos(a),
      46.0 + 4.7 * Math.sin(a),
      0.9,
      b.mappedRep(riwaqColMap),
    );
    // 8 Radial Brass Ablution Faucet Taps & Washing Basins between the Midha'a columns (`Plumbing`)
    const tapAngle = (2 * Math.PI * i) / 8;
    const tapId = addProduct(
      0,
      "IFCSANITARYTERMINAL",
      `Midhaa_Brass_Ablution_Tap_${i}`,
      43.5 + 5.32 * Math.cos(tapAngle) - 0.18,
      46.0 + 5.32 * Math.sin(tapAngle) - 0.18,
      0.55,
      b.boxRep(0.36, 0.36, 0.42, true),
      "plumbing",
      ".WASHHANDBASIN.",
    );
    plumbWaterSysElems.push(tapId);
    if (i === 0) b.connectMepPorts(midhaaFeedPipeId, tapId, "DOMESTICCOLDWATER", "feed-tap0");
  }
  addWall(0, "Midhaa_OctagonDrum", 43.5, 46.0, 4.92, b.polygonPrismRep(8, 4.95, 1.55));
  addRoof(0, "Midhaa_LeadDome", 43.5, 46.0, 6.49, b.revolvedProfileRep(buildDomeProfile(4.65, 3.4, 0.25)));
  addRoof(
    0,
    "Midhaa_BrassFinial",
    43.5,
    46.0,
    10.16,
    b.revolvedProfileRep([
      [0, 0],
      [0.2, 0],
      [0.08, 0.6],
      [0, 1.3],
    ]),
  );

  // Secondary Domed Pavilion (Qubba) at (69.0, 44.5)
  addSlab(0, "Qubba_Plinth_BasaltMarble", 65.4, 40.9, 0.16, b.boxRep(7.2, 7.2, 0.34));
  for (const [ci, [cx, cy]] of [
    [66.2, 41.7],
    [71.8, 41.7],
    [66.2, 47.3],
    [71.8, 47.3],
  ].entries()) {
    addColumn(0, `Qubba_CornerColumn_${ci}`, cx, cy, 0.52, b.mappedRep(riwaqColMap));
  }
  addWall(0, "Qubba_Drum_Limestone", 69.0, 44.5, 4.54, b.polygonPrismRep(8, 3.6, 1.35));
  addRoof(0, "Qubba_LeadDome", 69.0, 44.5, 5.91, b.revolvedProfileRep(buildDomeProfile(3.45, 2.75, 0.18)));
  addRoof(
    0,
    "Qubba_BrassFinial",
    69.0,
    44.5,
    8.86,
    b.revolvedProfileRep([
      [0, 0],
      [0.14, 0],
      [0.06, 0.4],
      [0, 0.9],
    ]),
  );

  // =========================================================================
  // 6. HOLLOW-CORE 45.0m SELJUK MINARET + HELICAL STAIR + SEISMIC TENDONS
  // =========================================================================
  const mx = 7.6;
  const my = 71.8;

  // Hollow masonry shaft tiers (`inner stairwell void R = 1.55m`) centered on `(mx, my)`!
  addWall(0, "Minaret_T1_HollowPlinthShaft", mx, my, 0.16, b.hollowSquareShaftRep(5.1, 1.55, 9.8));
  addWall(0, "Minaret_T1_BasaltCornice", mx, my, 9.98, b.hollowSquareShaftRep(5.44, 1.55, 0.48));
  const blindArch2 = [
    { cx: 1.25, width: 1.05, impostZ: 2.0, apexZ: 3.4 },
    { cx: 2.95, width: 1.05, impostZ: 2.0, apexZ: 3.4 },
  ];
  addWall(
    0,
    "Minaret_T1_SouthBlindArcade",
    mx - 2.1,
    my - 2.84,
    4.1,
    b.pointedArchWallRep("X", 4.2, 0.24, 5.2, blindArch2),
  );
  addWall(
    0,
    "Minaret_T1_EastBlindArcade",
    mx + 2.6,
    my - 2.1,
    4.1,
    b.pointedArchWallRep("Y", 4.2, 0.24, 5.2, blindArch2),
  );

  addWall(1, "Minaret_T2_HollowOrnateShaft", mx, my, 5.98, b.hollowSquareShaftRep(4.84, 1.5, 9.1));
  addWall(
    1,
    "Minaret_T2_SouthBlindArcade",
    mx - 2.1,
    my - 2.7,
    7.1,
    b.pointedArchWallRep("X", 4.2, 0.24, 7.0, blindArch2),
  );
  addWall(
    1,
    "Minaret_T2_EastBlindArcade",
    mx + 2.46,
    my - 2.1,
    7.1,
    b.pointedArchWallRep("Y", 4.2, 0.24, 7.0, blindArch2),
  );
  addWall(1, "Minaret_T2_BasaltFriezeBand", mx, my, 15.1, b.hollowSquareShaftRep(5.24, 1.5, 0.55));

  addWall(1, "Minaret_T3_HollowShaft", mx, my, 15.67, b.hollowSquareShaftRep(4.64, 1.45, 8.2));
  addWindow(1, "Minaret_T3_SouthWinL", mx - 1.35, my - 2.55, 17.8, 0.9, 0.2, 2.4);
  addWindow(1, "Minaret_T3_SouthWinR", mx + 0.45, my - 2.55, 17.8, 0.9, 0.2, 2.4);
  addWindow(1, "Minaret_T3_EastWinL", mx + 2.35, my - 1.35, 17.8, 0.2, 0.9, 2.4);
  addWindow(1, "Minaret_T3_EastWinR", mx + 2.35, my + 0.45, 17.8, 0.2, 0.9, 2.4);
  addWall(1, "Minaret_T3_BasaltAblaqBand", mx, my, 23.89, b.hollowSquareShaftRep(5.04, 1.45, 0.52));

  addWall(2, "Minaret_T4_HollowUpperShaft", mx, my, 4.95, b.hollowSquareShaftRep(4.52, 1.42, 5.8));
  addWindow(2, "Minaret_T4_ArchLouver_S", mx - 0.65, my - 2.48, 6.4, 1.3, 0.2, 2.5);
  addWindow(2, "Minaret_T4_ArchLouver_E", mx + 2.28, my - 0.65, 6.4, 0.2, 1.3, 2.5);

  // Internal Minaret Central Newel Column, Spiral Stone Stair Flights, 4 Vertical Seismic Post-Tensioning Tendons & Riser Conduit!
  // All sit inside `r < 1.38m` around `(mx, my)` from `Z = 0.2 .. 34.5m` — zero intersection with `R >= 1.42m` hollow shaft!
  addColumn(0, "Minaret_Internal_NewelColumn_Lower", mx, my, 0.18, b.cylinderRep(0.24, 17.8));
  addColumn(2, "Minaret_Internal_NewelColumn_Upper", mx, my, -5.95, b.cylinderRep(0.24, 16.6));

  // 20 Helical Stone Stair Treads climbing around the central newel (`R: 0.36..1.16m`)
  const stepRep = b.boxRep(0.76, 0.32, 0.22, true);
  for (let s = 0; s < 20; s++) {
    const ang = s * 0.72;
    const sx = mx + 0.72 * Math.cos(ang) - 0.38;
    const sy = my + 0.72 * Math.sin(ang) - 0.16;
    const worldZ = 1.2 + s * 1.62;
    if (worldZ < 24.0) {
      addProduct(0, "IFCSTAIR", `Minaret_SpiralStair_Step_${s}`, sx, sy, worldZ, stepRep, "arch", ".SPIRAL_STAIR.");
    } else {
      addProduct(
        2,
        "IFCSTAIR",
        `Minaret_SpiralStair_Step_${s}`,
        sx,
        sy,
        worldZ - 24.0,
        stepRep,
        "arch",
        ".SPIRAL_STAIR.",
      );
    }
  }

  // 4 Full-Height Stainless Steel Vertical Post-Tensioning Seismic Tendons at `r = 1.26m` (`Struct`)
  for (const [ti, [ox, oy]] of [
    [-0.89, -0.89],
    [0.89, -0.89],
    [-0.89, 0.89],
    [0.89, 0.89],
  ].entries()) {
    addProduct(
      0,
      "IFCMEMBER",
      `Minaret_Seismic_Tendon_Lower_${ti}`,
      mx + ox,
      my + oy,
      0.2,
      b.cylinderRep(0.055, 23.6),
      "struct",
      ".POST.",
    );
    addProduct(
      2,
      "IFCMEMBER",
      `Minaret_Seismic_Tendon_Upper_${ti}`,
      mx + ox,
      my + oy,
      0.0,
      b.cylinderRep(0.055, 10.65),
      "struct",
      ".POST.",
    );
  }

  // Vertical Armored Minaret Electrical Power & Call-to-Prayer Riser Conduit (`r = 1.24m`, `Elec`)
  const minaretRiserId = addProduct(
    2,
    "IFCCABLESEGMENT",
    "Elec_Minaret_ArmoredRiserCable",
    mx,
    my + 1.24,
    -16.0,
    b.cylinderRep(0.045, 26.6),
    "elec",
    ".CABLESEGMENT.",
  );
  elecPowerSysElems.push(minaretRiserId);

  // Flared Tapered Muqarnas Corbel Gallery + Stone Balustrades + Handrail + Floodlights
  addWall(2, "Minaret_T4_MuqarnasCorbelLower", mx, my, 10.77, b.taperedBoxRep(4.56, 4.56, 5.35, 5.35, 0.82));
  addWall(2, "Minaret_T4_MuqarnasCorbelUpper", mx, my, 11.61, b.taperedBoxRep(5.35, 5.35, 6.1, 6.1, 0.82));
  addSlab(2, "Minaret_T4_BalconyFloor", mx - 3.05, my - 3.05, 12.45, b.boxRep(6.1, 6.1, 0.26));
  addWall(2, "Minaret_T4_Balustrade_S", mx - 3.05, my - 3.05, 12.73, b.boxRep(6.1, 0.26, 1.0));
  addWall(2, "Minaret_T4_Balustrade_N", mx - 3.05, my + 2.79, 12.73, b.boxRep(6.1, 0.26, 1.0));
  addWall(2, "Minaret_T4_Balustrade_W", mx - 3.05, my - 2.77, 12.73, b.boxRep(0.26, 5.54, 1.0));
  addWall(2, "Minaret_T4_Balustrade_E", mx + 2.79, my - 2.77, 12.73, b.boxRep(0.26, 5.54, 1.0));
  addProduct(
    2,
    "IFCRAILING",
    "Minaret_T4_CedarBalconyRail",
    mx - 3.1,
    my - 3.1,
    13.75,
    b.boxRep(6.2, 0.34, 0.14),
    "arch",
    ".BALUSTRADE.",
  );

  // 4 Minaret Balcony LED Architectural Uplights & Acoustic Drivers (`Elec`)
  for (const [fi, [fx, fy]] of [
    [mx - 2.55, my - 2.55],
    [mx + 2.25, my - 2.55],
    [mx - 2.55, my + 2.25],
    [mx + 2.25, my + 2.25],
  ].entries()) {
    const flId = addProduct(
      2,
      "IFCLIGHTFIXTURE",
      `Minaret_Balcony_BrassFloodlight_${fi}`,
      fx,
      fy,
      13.92,
      b.boxRep(0.3, 0.3, 0.28, true),
      "elec",
      ".DIRECTIONSOURCE.",
    );
    elecLightSysElems.push(flId);
  }

  // Tier 5 Octagonal Lantern + Revolved Lead Dome + Brass Finial + Summit Aviation Beacon (`45.0m`)
  addWall(2, "Minaret_T5_OctagonalLantern", mx, my, 12.73, b.polygonPrismRep(8, 2.05, 4.18));
  addWall(2, "Minaret_T5_LanternBasaltCollar", mx, my, 16.93, b.polygonPrismRep(8, 2.22, 0.3));
  addRoof(2, "Minaret_T5_LeadDome", mx, my, 17.25, b.revolvedProfileRep(buildDomeProfile(2.12, 2.4, 0.15)));
  addRoof(
    2,
    "Minaret_T5_BrassFinial_Spire",
    mx,
    my,
    19.82,
    b.revolvedProfileRep([
      [0, 0],
      [0.24, 0],
      [0.09, 0.4],
      [0.19, 0.75],
      [0.07, 1.1],
      [0.04, 1.18],
      [0, 1.18],
    ]),
  );

  // =========================================================================
  // 7. ARCHIVE WING, STRUCTURAL SEISMIC RING, HVAC NETWORK, SOLAR MICROGRID & FIRE
  // =========================================================================
  // Intentional defect: skipCommonPset -> missing FireRating (1x IFC5004 lint + Fire code-pack fail!)
  const archiveFirePartitionId = addWall(
    0,
    "Archive_FirePartition",
    86.0,
    1.48,
    wallBaseZ,
    b.pointedArchWallRep("Y", 19.3, 0.45, 11.45, [{ cx: 9.8, width: 2.3, impostZ: 2.45, apexZ: 3.9 }]),
    { skipCommonPset: true, isExternal: false },
  );
  const archiveDoorId = addDoor("Archive_ConnectingDoor", 86.05, 10.15, wallBaseZ, 2.2, 0.35, 2.45, true, false);
  linkOpeningFill(archiveFirePartitionId, archiveDoorId, "archive-door");

  // Structural Seismic Steel Ring Tie-Beams & Bolted 316L Anchor Gusset Plates (`Level 01`, `zRel >= 2.50 -> Z >= 7.0m`)
  const tieBeamId = addProduct(
    1,
    "IFCBEAM",
    "SteelTieBeam_B102",
    87.5,
    4.2,
    2.5,
    b.boxRep(14.5, 0.42, 0.36),
    "struct",
    ".BEAM.",
    "Galvanized Seismic Retrofit Tie Beam (350 mm Web)",
  );
  addProduct(
    1,
    "IFCBEAM",
    "SteelTieBeam_HaramNorthRing",
    12.0,
    19.8,
    2.5,
    b.boxRep(72.0, 0.36, 0.35),
    "struct",
    ".BEAM.",
  );
  addProduct(
    1,
    "IFCBEAM",
    "SteelTieBeam_HaramSouthRing",
    12.0,
    2.2,
    2.5,
    b.boxRep(72.0, 0.36, 0.35),
    "struct",
    ".BEAM.",
  );
  // Companion 350 mm Austenitic Stainless Anchor Gusset Plates matching `minaret_seismic_anchor.scad`
  addProduct(
    0,
    "IFCBEAM",
    "Minaret_Seismic_Anchor_Plate",
    mx - 1.2,
    my - 3.16,
    3.8,
    b.boxRep(2.4, 0.24, 0.35),
    "struct",
    ".BEAM.",
  );
  for (const [gi, [gx, gy]] of [
    [87.1, 4.18],
    [102.05, 4.18],
    [11.6, 19.78],
    [84.05, 19.78],
  ].entries()) {
    addProduct(
      1,
      "IFCPLATE",
      `Seismic_Anchor_GussetPlate_${gi}`,
      gx,
      gy,
      2.48,
      b.boxRep(0.35, 0.46, 0.38, true),
      "struct",
      ".GUSSET_PLATE.",
    );
  }

  // Overhead Archive & Haram Conservation HVAC Ductwork + Dampers + 10 Air Diffusers (`Level 01`)
  // Intentional 80 mm Z-clash between `ConservationDuct_D101` (`zRel = 2.78`) and `SteelTieBeam_B102` (`zRel = 2.50..2.86`)!
  const clashingDuctId = addProduct(
    1,
    "IFCDUCTSEGMENT",
    "ConservationDuct_D101",
    93.0,
    2.2,
    2.78,
    b.boxRep(0.42, 6.2, 0.32),
    "hvac",
    ".RIGIDSEGMENT.",
    "Low-Velocity Manuscript Conservation Supply Branch",
  );
  const archiveTrunkDuctId = addProduct(
    1,
    "IFCDUCTSEGMENT",
    "HVAC_ArchiveMainTrunk_D100",
    88.0,
    13.5,
    3.35,
    b.boxRep(13.5, 0.55, 0.38),
    "hvac",
    ".RIGIDSEGMENT.",
  );
  const haramSupplyDuctId = addProduct(
    1,
    "IFCDUCTSEGMENT",
    "HVAC_HaramDisplacementTrunk_D200",
    16.0,
    11.0,
    3.35,
    b.boxRep(66.0, 0.55, 0.38),
    "hvac",
    ".RIGIDSEGMENT.",
  );
  const elbow1Id = addProduct(
    1,
    "IFCDUCTFITTING",
    "HVAC_ArchiveSupply_Elbow90",
    93.0,
    12.8,
    3.35,
    b.boxRep(0.55, 0.55, 0.38, true),
    "hvac",
    ".BEND.",
  );
  const fireDamperId = addProduct(
    1,
    "IFCDAMPER",
    "HVAC_ArchiveWall_FireDamper_FD1",
    86.55,
    11.0,
    3.32,
    b.boxRep(0.38, 0.62, 0.44, true),
    "hvac",
    ".FIREDAMPER.",
  );
  hvacSysElems.push(clashingDuctId, archiveTrunkDuctId, haramSupplyDuctId, elbow1Id, fireDamperId);
  b.connectMepPorts(plantDuctHeaderId, archiveTrunkDuctId, "AIRCONDITIONING", "hdr-archtrunk");
  b.connectMepPorts(archiveTrunkDuctId, fireDamperId, "AIRCONDITIONING", "archtrunk-fd1");
  b.connectMepPorts(fireDamperId, haramSupplyDuctId, "AIRCONDITIONING", "fd1-haramtrunk");

  // 10 Low-Velocity Conservation & Haram Air Diffusers (`Z_world = 7.45m` -> `zRel = 2.95`)
  const diffuserRep = b.boxRep(0.6, 0.6, 0.14, true);
  for (let di = 0; di < 6; di++) {
    const diffId = addProduct(
      1,
      "IFCAIRTERMINAL",
      `HVAC_Haram_Diffuser_${di}`,
      20.0 + di * 11.5,
      10.1,
      2.95,
      diffuserRep,
      "hvac",
      ".DIFFUSER.",
    );
    hvacSysElems.push(diffId);
    if (di === 0) b.connectMepPorts(haramSupplyDuctId, diffId, "AIRCONDITIONING", "haramtrunk-diff0");
  }
  for (let di = 0; di < 4; di++) {
    const diffId = addProduct(
      1,
      "IFCAIRTERMINAL",
      `HVAC_Archive_Diffuser_${di}`,
      89.0 + di * 3.4,
      14.4,
      2.95,
      diffuserRep,
      "hvac",
      ".DIFFUSER.",
    );
    hvacSysElems.push(diffId);
  }

  // Electrical Microgrid Switchgear & Battery Energy Storage in East Archive Electrical Alcove (`Level 00`)
  const bessId = addProduct(
    0,
    "IFCELECTRICFLOWSTORAGEDEVICE",
    "Elec_LiFePO4_BatteryBank_BESS1",
    98.8,
    16.2,
    wallBaseZ,
    b.boxRep(2.4, 0.85, 2.05),
    "elec",
    ".BATTERY.",
    "120 kWh LiFePO4 Solar Microgrid Blackout Reserve",
  );
  const txId = addProduct(
    0,
    "IFCTRANSFORMER",
    "Elec_MicrogridInverter_TX1",
    96.8,
    16.3,
    wallBaseZ,
    b.boxRep(1.3, 0.85, 1.65),
    "elec",
    ".INVERTER.",
  );
  const mdbId = addProduct(
    0,
    "IFCELECTRICDISTRIBUTIONBOARD",
    "Elec_MainSwitchboard_MDB1",
    98.8,
    18.0,
    wallBaseZ,
    b.boxRep(2.2, 0.6, 2.1),
    "elec",
    ".MAIN.",
  );
  const spdId = addProduct(
    0,
    "IFCPROTECTIVEDEVICE",
    "Elec_SurgeArrestor_SPD1",
    101.4,
    18.0,
    1.35,
    b.boxRep(0.55, 0.35, 0.65, true),
    "elec",
    ".SURGEARRESTER.",
  );
  const jbox1Id = addProduct(
    0,
    "IFCJUNCTIONBOX",
    "Elec_ArchiveJunctionBox_JB1",
    101.4,
    15.2,
    2.4,
    b.boxRep(0.4, 0.25, 0.4, true),
    "elec",
    ".POWER.",
  );
  elecPowerSysElems.push(bessId, txId, mdbId, spdId, jbox1Id);

  // 18 Concealed Low-Profile Rooftop Monocrystalline Solar PV Panels on East Haram/Archive Terrace (`Level 01`, `zRel = 7.84 -> Z = 12.34m`)
  let firstSolarId = 0;
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 6; col++) {
      const pvId = addProduct(
        1,
        "IFCSOLARDEVICE",
        `SolarPV_Microgrid_Panel_R${row}_C${col}`,
        88.2 + col * 2.45,
        2.5 + row * 2.2,
        7.84,
        b.mappedRep(solarPanelMap),
        "elec",
        ".SOLARPANEL.",
      );
      if (!firstSolarId) firstSolarId = pvId;
      elecPowerSysElems.push(pvId);
    }
  }
  const solarDcCableId = addProduct(
    1,
    "IFCCABLESEGMENT",
    "Elec_SolarDC_CombinerConduit",
    88.2,
    9.2,
    7.84,
    b.boxRep(14.2, 0.14, 0.12),
    "elec",
    ".CABLESEGMENT.",
  );
  elecPowerSysElems.push(solarDcCableId);
  b.connectMepPorts(firstSolarId, solarDcCableId, "ELECTRICAL", "pv0-dc");
  b.connectMepPorts(solarDcCableId, bessId, "ELECTRICAL", "dc-bess");
  b.connectMepPorts(bessId, txId, "ELECTRICAL", "bess-tx");
  b.connectMepPorts(txId, mdbId, "ELECTRICAL", "tx-mdb");
  b.connectMepPorts(mdbId, trayEastId, "ELECTRICAL", "mdb-trayE");
  if (firstChandelierId) b.connectMepPorts(trayEastId, firstChandelierId, "LIGHTING", "trayE-chand0");

  // Clean-Agent / Fine Water-Mist Fire Protection & Manuscript Conservation IoT Sensing (`Fire`)
  // Overhead Fire-Mist Header at `zRel = 6.2m` (`Level 00`, `6.2 >= 2.1m` clear headroom!)
  const fireHeaderArchiveId = addProduct(
    0,
    "IFCPIPESEGMENT",
    "FireMist_ArchiveHeader_Pipe",
    88.0,
    8.6,
    6.25,
    b.horizontalPipeRep("X", 0.055, 14.2),
    "fire",
    ".RIGIDSEGMENT.",
  );
  const fireHeaderHaramId = addProduct(
    0,
    "IFCPIPESEGMENT",
    "FireMist_HaramHeader_Pipe",
    16.0,
    19.2,
    6.25,
    b.horizontalPipeRep("X", 0.06, 68.0),
    "fire",
    ".RIGIDSEGMENT.",
  );
  const fireValveId = addProduct(
    0,
    "IFCVALVE",
    "FireMist_ZoneControlValve_FV1",
    87.3,
    8.5,
    6.15,
    b.boxRep(0.35, 0.35, 0.35, true),
    "fire",
    ".ISOLATING.",
  );
  fireSysElems.push(fireHeaderArchiveId, fireHeaderHaramId, fireValveId);

  const sprinklerRep = b.cylinderRep(0.08, 0.18);
  for (let si = 0; si < 6; si++) {
    const spkId = addProduct(
      0,
      "IFCFIRESUPPRESSIONTERMINAL",
      `Fire_ArchiveMistSprinkler_${si}`,
      89.2 + si * 2.3,
      8.6,
      5.98,
      sprinklerRep,
      "fire",
      ".SPRINKLER.",
    );
    fireSysElems.push(spkId);
    b.connectMepPorts(fireHeaderArchiveId, spkId, "FIRESUPPRESSION", `fhdrA-spk${si}`);
  }
  for (let si = 0; si < 8; si++) {
    const spkId = addProduct(
      0,
      "IFCFIRESUPPRESSIONTERMINAL",
      `Fire_HaramPortalMistSprinkler_${si}`,
      20.0 + si * 9.0,
      19.2,
      5.98,
      sprinklerRep,
      "fire",
      ".SPRINKLER.",
    );
    fireSysElems.push(spkId);
    b.connectMepPorts(fireHeaderHaramId, spkId, "FIRESUPPRESSION", `fhdrH-spk${si}`);
  }

  // Fire Alarm Strobes & Wireless Manuscript Microclimate Sensors + DDC Controller
  const strobeRep = b.boxRep(0.22, 0.16, 0.24, true);
  for (const [ai, [ax, ay]] of [
    [86.6, 9.6],
    [103.3, 11.2],
    [50.4, 20.6],
    [12.8, 68.6],
  ].entries()) {
    const almId = addProduct(0, "IFCALARM", `Fire_AlarmStrobe_${ai}`, ax, ay, 3.2, strobeRep, "fire", ".LIGHT.");
    fireSysElems.push(almId);
  }
  const sensorRep = b.boxRep(0.16, 0.12, 0.18, true);
  for (let th = 0; th < 6; th++) {
    const senId = addProduct(
      0,
      "IFCSENSOR",
      `Fire_ArchiveMicroclimateSensor_TH${th}`,
      88.5 + (th % 3) * 5.8,
      3.0 + Math.floor(th / 3) * 12.0,
      2.2,
      sensorRep,
      "fire",
      ".HUMIDITYSENSOR.",
    );
    fireSysElems.push(senId);
  }
  const ddcId = addProduct(
    0,
    "IFCCONTROLLER",
    "Fire_ArchiveConservation_DDC1",
    86.6,
    3.5,
    1.6,
    b.boxRep(0.5, 0.22, 0.65, true),
    "fire",
    ".PROGRAMMABLE.",
  );
  fireSysElems.push(ddcId);

  // =========================================================================
  // 8. SEMANTIC IFC4 DISTRIBUTION SYSTEMS (`IFCDISTRIBUTIONSYSTEM`)
  // =========================================================================
  const registerSystem = (name: string, longName: string, predefined: string, elems: number[]) => {
    if (elems.length === 0) return;
    const sysId = b.add(
      `IFCDISTRIBUTIONSYSTEM('${b.guid(`sys:${name}`)}',$,'${name}','${longName}',$,'${longName}',.${predefined}.)`,
    );
    b.add(
      `IFCRELASSIGNSTOGROUP('${b.guid(`sysrel:${name}`)}',$,$,$,(${elems.map((id) => b.ref(id)).join(",")}),.PRODUCT.,${b.ref(sysId)})`,
    );
  };
  registerSystem(
    "Sys_HVAC_Conservation",
    "Heritage Manuscript & Haram Displacement HVAC",
    "AIRCONDITIONING",
    hvacSysElems,
  );
  registerSystem(
    "Sys_Plumbing_Cistern_Ablution",
    "Rainwater Cistern & Midhaa Ablution Supply",
    "DOMESTICCOLDWATER",
    plumbWaterSysElems,
  );
  registerSystem(
    "Sys_Plumbing_Storm_Greywater",
    "Courtyard Storm & Greywater Harvesting",
    "STORMWATER",
    plumbStormSysElems,
  );
  registerSystem(
    "Sys_Electrical_Solar_Microgrid",
    "400V Rooftop Solar PV & LiFePO4 Microgrid",
    "ELECTRICAL",
    elecPowerSysElems,
  );
  registerSystem(
    "Sys_Electrical_Heritage_Lighting",
    "Haram Brass Chandeliers & Riwaq Lanterns",
    "LIGHTING",
    elecLightSysElems,
  );
  registerSystem(
    "Sys_Fire_CleanAgent_Mist",
    "Archive Fine Water-Mist Suppression & IoT",
    "FIRESUPPRESSION",
    fireSysElems,
  );

  // =========================================================================
  // 9. THERMAL & EGRESS IFCSPACES + IFCRELSPACEBOUNDARY + QTO
  // =========================================================================
  interface SpaceSpec {
    name: string;
    x: number;
    y: number;
    dx: number;
    dy: number;
    h: number;
    compartment: string;
    isExitRoute: boolean;
    travelDistM: number;
    boundedWalls: number[];
  }
  const spaceSpecs: SpaceSpec[] = [
    {
      name: "Room_Haram_Prayer",
      x: 1.5,
      y: 1.5,
      dx: 84.5,
      dy: 19.5,
      h: 11.4,
      compartment: "ZoneA",
      isExitRoute: false,
      travelDistM: 16.0,
      boundedWalls: [archiveFirePartitionId],
    },
    {
      name: "Room_Archive_Museum",
      x: 86.5,
      y: 1.5,
      dx: 17.3,
      dy: 19.5,
      h: 7.2,
      compartment: "ZoneB",
      isExitRoute: false,
      travelDistM: 11.0,
      boundedWalls: [archiveFirePartitionId],
    },
    {
      name: "Corridor_EastRiwaq",
      x: 96.6,
      y: 22.0,
      dx: 7.2,
      dy: 47.0,
      h: 6.5,
      compartment: "ZoneB",
      isExitRoute: true,
      travelDistM: 14.0,
      boundedWalls: [],
    },
    {
      name: "Corridor_NorthRiwaq",
      x: 12.6,
      y: 69.8,
      dx: 84.0,
      dy: 6.7,
      h: 6.5,
      compartment: "ZoneC",
      isExitRoute: true,
      travelDistM: 18.0,
      boundedWalls: [],
    },
    {
      name: "Corridor_WestRiwaq",
      x: 1.2,
      y: 22.0,
      dx: 7.2,
      dy: 47.0,
      h: 6.5,
      compartment: "ZoneC",
      isExitRoute: true,
      travelDistM: 15.0,
      boundedWalls: [],
    },
    {
      name: "Zone_Courtyard_Sahn",
      x: 9.2,
      y: 22.1,
      dx: 86.6,
      dy: 46.9,
      h: 12.0,
      compartment: "ZoneSahn",
      isExitRoute: true,
      travelDistM: 10.0,
      boundedWalls: [],
    },
  ];

  const spaceIds = new Map<string, number>();
  for (const sp of spaceSpecs) {
    const spPl = b.localPlacement(storey0Pl, sp.x, sp.y, 0.16);
    const spId = b.add(
      `IFCSPACE('${b.guid(`space:${sp.name}`)}',$,'${sp.name}',$,$,${b.ref(spPl)},$,$,.ELEMENT.,.INTERNAL.,0.)`,
    );
    s0Items.push(spId);
    counts.spaces += 1;
    spaceIds.set(sp.name, spId);

    b.attachSpaceQuantities(spId, sp.dx * sp.dy, sp.h, `qto:${sp.name}`);
    b.attachPsetProps(
      spId,
      "Pset_SpaceCommon",
      [
        { name: "FireCompartment", valueExpr: `IFCLABEL('${sp.compartment}')` },
        { name: "IsExitRoute", valueExpr: `IFCBOOLEAN(.${sp.isExitRoute ? "T" : "F"}.)` },
        { name: "TravelDistance", valueExpr: `IFCREAL(${fmt(sp.travelDistM)})` },
        { name: "ClearHeight", valueExpr: `IFCREAL(${fmt(sp.h)})` },
      ],
      `pset:space:${sp.name}`,
    );

    for (const wallId of sp.boundedWalls) {
      b.add(
        `IFCRELSPACEBOUNDARY('${b.guid(`sb:${sp.name}:${wallId}`)}',$,$,$,${b.ref(spId)},${b.ref(wallId)},$,.VIRTUAL.,.INTERNAL.)`,
      );
    }
  }

  const linkBoundary = (
    spaceName: string,
    elemId: number | undefined,
    internalOrExt: "INTERNAL" | "EXTERNAL",
    tag: string,
  ) => {
    const spId = spaceIds.get(spaceName);
    if (!spId || !elemId) return;
    b.add(
      `IFCRELSPACEBOUNDARY('${b.guid(`sb:${tag}`)}',$,$,$,${b.ref(spId)},${b.ref(elemId)},$,.PHYSICAL.,.${internalOrExt}.)`,
    );
  };
  linkBoundary("Room_Haram_Prayer", haramMainDoorId, "EXTERNAL", "haram-main");
  linkBoundary("Room_Haram_Prayer", haramNorthDoorId, "INTERNAL", "haram-north");
  linkBoundary("Room_Archive_Museum", narrowDoorId, "EXTERNAL", "archive-narrow");
  linkBoundary("Corridor_EastRiwaq", narrowDoorId, "EXTERNAL", "east-narrow");
  linkBoundary("Corridor_NorthRiwaq", northDoorId, "EXTERNAL", "north-portal");
  linkBoundary("Corridor_WestRiwaq", westDoorId, "EXTERNAL", "west-portal");
  linkBoundary("Zone_Courtyard_Sahn", haramMainDoorId, "EXTERNAL", "sahn-haram");

  // Spatial containment relations across all 4 storeys
  b.add(
    `IFCRELCONTAINEDINSPATIALSTRUCTURE('${b.guid("contain:sB1")}',$,$,$,(${sB1Items.map((id) => b.ref(id)).join(",")}),${b.ref(storeyB1Id)})`,
  );
  b.add(
    `IFCRELCONTAINEDINSPATIALSTRUCTURE('${b.guid("contain:s0")}',$,$,$,(${s0Items.map((id) => b.ref(id)).join(",")}),${b.ref(storey0Id)})`,
  );
  b.add(
    `IFCRELCONTAINEDINSPATIALSTRUCTURE('${b.guid("contain:s1")}',$,$,$,(${s1Items.map((id) => b.ref(id)).join(",")}),${b.ref(storey1Id)})`,
  );
  b.add(
    `IFCRELCONTAINEDINSPATIALSTRUCTURE('${b.guid("contain:s2")}',$,$,$,(${s2Items.map((id) => b.ref(id)).join(",")}),${b.ref(storey2Id)})`,
  );

  return {
    stepText: b.finishHeaderFooter(),
    stats: counts,
  };
}

function main() {
  const { stepText, stats } = generateAleppoMosqueIfc();
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, stepText, "utf8");
  const lines = stepText.split("\n").length;
  console.log(
    `Generated ${path.relative(process.cwd(), OUT_PATH)} (${lines} lines, ${Buffer.byteLength(stepText)} bytes)`,
  );
  console.log("Domain summary:", JSON.stringify(stats));
}

main();
