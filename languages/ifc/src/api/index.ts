// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseSpfArgs, splitSpfArgs } from "../ifc-utils.js";
import { indexIfcDocument } from "../indexing.js";
import { parseIfcHeader, scanIfcEntities } from "../schema.js";
import type { IfcHeaderMetadata, IfcParamValue } from "../types.js";
import { generateIfcGuid, updateIfcPropertyValue } from "../writeback.js";

/** Options for creating a new blank IFC model via {@link IfcModel.create}. */
export interface IfcModelCreateOptions {
  schema?: "IFC4" | "IFC4X3" | undefined;
  projectName?: string | undefined;
  siteName?: string | undefined;
  buildingName?: string | undefined;
  lengthUnit?: "METRE" | "MILLIMETRE" | undefined;
  author?: string | undefined;
  organization?: string | undefined;
}

/** Options for {@link IfcModel.addWall}. */
export interface AddIfcWallOptions {
  name: string;
  storeyId: number;
  start: readonly [number, number];
  end: readonly [number, number];
  height: number;
  thickness: number;
  elevationM?: number | undefined;
  fireRating?: string | undefined;
  isExternal?: boolean | undefined;
  material?: string | undefined;
  predefinedType?: string | undefined;
}

/** Options for {@link IfcModel.addSlab}. */
export interface AddIfcSlabOptions {
  name: string;
  storeyId: number;
  origin: readonly [number, number, number];
  width: number;
  depth: number;
  thickness: number;
  predefinedType?: "FLOOR" | "ROOF" | "LANDING" | "BASESLAB" | "NOTDEFINED" | undefined;
}

/** Options for {@link IfcModel.addOpening}. */
export interface AddIfcOpeningOptions {
  hostElementId: number;
  name: string;
  /** Signed offset along the host wall's local X axis relative to its midpoint (metres). */
  offsetAlongHost: number;
  sillHeight: number;
  width: number;
  height: number;
  thickness?: number | undefined;
}

/** Options for {@link IfcModel.addDoor} and {@link IfcModel.addWindow}. */
export interface AddIfcOpeningFillOptions {
  openingId: number;
  storeyId: number;
  name: string;
  width: number;
  height: number;
}

interface StoredSpfEntity {
  id: number;
  type: string;
  rawArgs: string;
}

function escapeSpfStr(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function fmtNum(val: number): string {
  if (!Number.isFinite(val)) return "0.0";
  const rounded = Math.round(val * 1_000_000) / 1_000_000;
  return Number.isInteger(rounded) ? `${rounded}.0` : String(rounded);
}

function containsRefInParam(param: IfcParamValue | undefined, targetId: number): boolean {
  if (!param) return false;
  if (param.kind === "ref") return param.id === targetId;
  if (param.kind === "list") return param.items.some((item) => containsRefInParam(item, targetId));
  if (param.kind === "typed") return containsRefInParam(param.value, targetId);
  return false;
}

function formatParamValue(param: IfcParamValue): string {
  if (param === null) return "$";
  switch (param.kind) {
    case "derived":
      return "*";
    case "ref":
      return `#${param.id}`;
    case "string":
      return escapeSpfStr(param.value);
    case "number":
      return param.isInteger ? String(Math.round(param.value)) : fmtNum(param.value);
    case "enum":
      return `.${param.value}.`;
    case "typed":
      return `${param.type}(${formatParamValue(param.value)})`;
    case "list":
      return `(${param.items.map(formatParamValue).join(",")})`;
  }
}

/**
 * Fluent programmatic BIM authoring model for ISO 10303-21 IFC4 / IFC4X3 STEP SPF files.
 */
export class IfcModel {
  private schema: string;
  private header: IfcHeaderMetadata;
  private entities = new Map<number, StoredSpfEntity>();
  private nextId = 1;
  private lengthUnitFactor = 1;

  private ownerHistoryId: number | null = null;
  private contextId: number | null = null;
  private dirZId: number | null = null;
  private dirXId: number | null = null;
  private origin3DId: number | null = null;
  private origin2DId: number | null = null;
  private buildingId: number | null = null;

  private constructor(schema: string, header: IfcHeaderMetadata) {
    this.schema = schema;
    this.header = header;
  }

  /** Creates a new initialized IFC4/IFC4X3 project hierarchy (Project -> Site -> Building + SI units). */
  static create(options: IfcModelCreateOptions = {}): IfcModel {
    const schema = options.schema ?? "IFC4";
    const projectName = options.projectName ?? "ModelScriptProject";
    const siteName = options.siteName ?? "MainSite";
    const buildingName = options.buildingName ?? "MainBuilding";
    const lengthUnit = options.lengthUnit ?? "METRE";
    const author = options.author ?? "ModelScript Architect";
    const org = options.organization ?? "ModelScript AEC";

    const header: IfcHeaderMetadata = {
      descriptions: ["ViewDefinition [CoordinationView_V2.0]"],
      implementationLevel: "2;1",
      fileName: `${projectName}.ifc`,
      timeStamp: "2026-01-01T00:00:00",
      author,
      organization: org,
      preprocessorVersion: "ModelScript IFC SDK 1.0",
      originatingSystem: "ModelScript BIM API",
      authorization: "",
      schemas: [schema],
    };

    const model = new IfcModel(schema, header);
    model.lengthUnitFactor = lengthUnit === "MILLIMETRE" ? 0.001 : 1;

    const pt0 = model.addRaw("IFCCARTESIANPOINT", "(0.,0.,0.)");
    const dirZ = model.addRaw("IFCDIRECTION", "(0.,0.,1.)");
    const dirX = model.addRaw("IFCDIRECTION", "(1.,0.,0.)");
    const ax3 = model.addRaw("IFCAXIS2PLACEMENT3D", `#${pt0},#${dirZ},#${dirX}`);
    const pt2 = model.addRaw("IFCCARTESIANPOINT", "(0.,0.)");
    const ax2 = model.addRaw("IFCAXIS2PLACEMENT2D", `#${pt2},$`);
    const ctx = model.addRaw("IFCGEOMETRICREPRESENTATIONCONTEXT", `$,'Model',3,1.E-05,#${ax3},$`);

    const lenPrefix = lengthUnit === "MILLIMETRE" ? ".MILLI." : "$";
    const lenUnit = model.addRaw("IFCSIUNIT", `*, .LENGTHUNIT., ${lenPrefix}, .METRE.`);
    const areaUnit = model.addRaw("IFCSIUNIT", "*, .AREAUNIT., $, .SQUARE_METRE.");
    const volUnit = model.addRaw("IFCSIUNIT", "*, .VOLUMEUNIT., $, .CUBIC_METRE.");
    const angleUnit = model.addRaw("IFCSIUNIT", "*, .PLANEANGLEUNIT., $, .RADIAN.");
    const unitAssign = model.addRaw("IFCUNITASSIGNMENT", `(#${lenUnit},#${areaUnit},#${volUnit},#${angleUnit})`);

    const person = model.addRaw("IFCPERSON", `$,${escapeSpfStr(author)},$,$,$,$,$,$`);
    const orgEnt = model.addRaw("IFCORGANIZATION", `$,${escapeSpfStr(org)},$,$,$`);
    const pAndO = model.addRaw("IFCPERSONANDORGANIZATION", `#${person},#${orgEnt},$`);
    const app = model.addRaw("IFCAPPLICATION", `#${orgEnt},'1.0','ModelScript','MSX-IFC'`);
    const oh = model.addRaw("IFCOWNERHISTORY", `#${pAndO},#${app},$,.ADDED.,1700000000,$,$,1700000000`);

    const proj = model.addRaw(
      "IFCPROJECT",
      `${escapeSpfStr(generateIfcGuid())},#${oh},${escapeSpfStr(projectName)},$,$,$,$,(#${ctx}),#${unitAssign}`,
    );

    const sitePlace = model.addRaw("IFCLOCALPLACEMENT", `$,#${ax3}`);
    const site = model.addRaw(
      "IFCSITE",
      `${escapeSpfStr(generateIfcGuid())},#${oh},${escapeSpfStr(siteName)},$,$,#${sitePlace},$,$,.ELEMENT.,$,$,$,$,$`,
    );
    const bldgPlace = model.addRaw("IFCLOCALPLACEMENT", `#${sitePlace},#${ax3}`);
    const bldg = model.addRaw(
      "IFCBUILDING",
      `${escapeSpfStr(generateIfcGuid())},#${oh},${escapeSpfStr(buildingName)},$,$,#${bldgPlace},$,$,.ELEMENT.,$,$,$`,
    );

    model.addRaw("IFCRELAGGREGATES", `${escapeSpfStr(generateIfcGuid())},#${oh},$,$,#${proj},(#${site})`);
    model.addRaw("IFCRELAGGREGATES", `${escapeSpfStr(generateIfcGuid())},#${oh},$,$,#${site},(#${bldg})`);

    model.ownerHistoryId = oh;
    model.contextId = ctx;
    model.dirZId = dirZ;
    model.dirXId = dirX;
    model.origin3DId = ax3;
    model.origin2DId = ax2;
    model.buildingId = bldg;
    return model;
  }

  /** Parses an existing ISO 10303-21 IFC SPF document into an editable `IfcModel`. */
  static fromSpf(spfText: string): IfcModel {
    const header = parseIfcHeader(spfText);
    const schema = header.schemas[0] ?? "IFC4";
    const model = new IfcModel(schema, header);
    model.loadSpfText(spfText);
    return model;
  }

  private loadSpfText(spfText: string): void {
    this.entities.clear();
    this.nextId = 1;
    this.ownerHistoryId = null;
    this.contextId = null;
    this.dirZId = null;
    this.dirXId = null;
    this.origin3DId = null;
    this.origin2DId = null;
    this.buildingId = null;

    const header = parseIfcHeader(spfText);
    if (header.schemas.length > 0) {
      this.schema = header.schemas[0]!;
      this.header = header;
    }

    const scanned = scanIfcEntities(spfText);
    for (const ent of scanned) {
      this.entities.set(ent.id, { id: ent.id, type: ent.type, rawArgs: ent.argsRaw });
      if (ent.id >= this.nextId) this.nextId = ent.id + 1;
      if (ent.type === "IFCOWNERHISTORY" && this.ownerHistoryId === null) this.ownerHistoryId = ent.id;
      if (ent.type === "IFCGEOMETRICREPRESENTATIONCONTEXT" && this.contextId === null) this.contextId = ent.id;
      if (ent.type === "IFCBUILDING" && this.buildingId === null) this.buildingId = ent.id;
    }

    const idx = indexIfcDocument(spfText);
    this.lengthUnitFactor = idx.units.lengthToMeter || 1;
  }

  private allocId(): number {
    while (this.entities.has(this.nextId)) this.nextId++;
    return this.nextId++;
  }

  private addRaw(type: string, rawArgs: string): number {
    const id = this.allocId();
    this.entities.set(id, { id, type: type.toUpperCase(), rawArgs });
    return id;
  }

  private toModelLen(meters: number): number {
    return meters / (this.lengthUnitFactor || 1);
  }

  private ensureSharedGeometryContext(): {
    oh: number;
    ctx: number;
    dirZ: number;
    origin3D: number;
    origin2D: number;
  } {
    if (this.ownerHistoryId === null) {
      const p = this.addRaw("IFCPERSON", "$,'Architect',$,$,$,$,$,$");
      const o = this.addRaw("IFCORGANIZATION", "$,'ModelScript',$,$,$");
      const po = this.addRaw("IFCPERSONANDORGANIZATION", `#${p},#${o},$`);
      const app = this.addRaw("IFCAPPLICATION", `#${o},'1.0','ModelScript','MSX-IFC'`);
      this.ownerHistoryId = this.addRaw("IFCOWNERHISTORY", `#${po},#${app},$,.ADDED.,1700000000,$,$,1700000000`);
    }
    if (this.dirZId === null) this.dirZId = this.addRaw("IFCDIRECTION", "(0.,0.,1.)");
    if (this.dirXId === null) this.dirXId = this.addRaw("IFCDIRECTION", "(1.,0.,0.)");
    if (this.origin3DId === null) {
      const p3 = this.addRaw("IFCCARTESIANPOINT", "(0.,0.,0.)");
      this.origin3DId = this.addRaw("IFCAXIS2PLACEMENT3D", `#${p3},#${this.dirZId},#${this.dirXId}`);
    }
    if (this.origin2DId === null) {
      const p2 = this.addRaw("IFCCARTESIANPOINT", "(0.,0.)");
      this.origin2DId = this.addRaw("IFCAXIS2PLACEMENT2D", `#${p2},$`);
    }
    if (this.contextId === null) {
      this.contextId = this.addRaw("IFCGEOMETRICREPRESENTATIONCONTEXT", `$,'Model',3,1.E-05,#${this.origin3DId},$`);
    }
    return {
      oh: this.ownerHistoryId,
      ctx: this.contextId,
      dirZ: this.dirZId,
      origin3D: this.origin3DId,
      origin2D: this.origin2DId,
    };
  }

  private getEntityPlacementId(entityId: number): number | null {
    const ent = this.entities.get(entityId);
    if (!ent) return null;
    const args = parseSpfArgs(ent.rawArgs);
    const p = args[5];
    return p && p.kind === "ref" ? p.id : null;
  }

  private appendRelatedToRel(
    relType: string,
    relatingIdx: number,
    relatedIdx: number,
    parentId: number,
    childId: number,
  ): void {
    for (const ent of this.entities.values()) {
      if (ent.type !== relType) continue;
      const args = parseSpfArgs(ent.rawArgs);
      const relating = args[relatingIdx];
      if (relating && relating.kind === "ref" && relating.id === parentId) {
        const listParam = args[relatedIdx];
        if (listParam && listParam.kind === "list") {
          if (!listParam.items.some((item) => item && item.kind === "ref" && item.id === childId)) {
            listParam.items.push({ kind: "ref", id: childId, raw: `#${childId}` });
            ent.rawArgs = args.map(formatParamValue).join(",");
          }
          return;
        }
      }
    }
    const { oh } = this.ensureSharedGeometryContext();
    if (relType === "IFCRELAGGREGATES") {
      this.addRaw(relType, `${escapeSpfStr(generateIfcGuid())},#${oh},$,$,#${parentId},(#${childId})`);
    } else if (relType === "IFCRELCONTAINEDINSPATIALSTRUCTURE") {
      this.addRaw(relType, `${escapeSpfStr(generateIfcGuid())},#${oh},$,$,(#${childId}),#${parentId}`);
    }
  }

  /** Adds an `IFCBUILDINGSTOREY` under the building and returns its entity `#id`. */
  addStorey(name: string, elevationM = 0): number {
    const { oh, origin3D } = this.ensureSharedGeometryContext();
    const bldgPlacement = this.buildingId !== null ? this.getEntityPlacementId(this.buildingId) : null;
    const pt = this.addRaw("IFCCARTESIANPOINT", `(0.,0.,${fmtNum(this.toModelLen(elevationM))})`);
    const ax = this.addRaw("IFCAXIS2PLACEMENT3D", `#${pt},$,$`);
    const placement = this.addRaw(
      "IFCLOCALPLACEMENT",
      `${bldgPlacement ? `#${bldgPlacement}` : "$"},#${ax ?? origin3D}`,
    );
    const storeyId = this.addRaw(
      "IFCBUILDINGSTOREY",
      `${escapeSpfStr(generateIfcGuid())},#${oh},${escapeSpfStr(name)},$,$,#${placement},$,$,.ELEMENT.,${fmtNum(this.toModelLen(elevationM))}`,
    );
    if (this.buildingId !== null) {
      this.appendRelatedToRel("IFCRELAGGREGATES", 4, 5, this.buildingId, storeyId);
    }
    return storeyId;
  }

  /** Adds a rectangular extruded `IFCWALL` from `start` to `end` in a storey, returning its `#id`. */
  addWall(opts: AddIfcWallOptions): number {
    const { oh, ctx, dirZ, origin3D, origin2D } = this.ensureSharedGeometryContext();
    const dx = opts.end[0] - opts.start[0];
    const dy = opts.end[1] - opts.start[1];
    const lengthM = Math.hypot(dx, dy);
    if (lengthM <= 1e-6) {
      throw new Error(`Wall '${opts.name}' start and end points must be distinct.`);
    }

    const ux = dx / lengthM;
    const uy = dy / lengthM;
    const midX = (opts.start[0] + opts.end[0]) * 0.5;
    const midY = (opts.start[1] + opts.end[1]) * 0.5;
    const elevZ = opts.elevationM ?? 0;

    const storeyPlace = this.getEntityPlacementId(opts.storeyId);
    const pt = this.addRaw(
      "IFCCARTESIANPOINT",
      `(${fmtNum(this.toModelLen(midX))},${fmtNum(this.toModelLen(midY))},${fmtNum(this.toModelLen(elevZ))})`,
    );
    const refDir = this.addRaw("IFCDIRECTION", `(${fmtNum(ux)},${fmtNum(uy)},0.)`);
    const ax = this.addRaw("IFCAXIS2PLACEMENT3D", `#${pt},#${dirZ},#${refDir}`);
    const wallPlace = this.addRaw("IFCLOCALPLACEMENT", `${storeyPlace ? `#${storeyPlace}` : "$"},#${ax}`);

    const profile = this.addRaw(
      "IFCRECTANGLEPROFILEDEF",
      `.AREA.,${escapeSpfStr(`${opts.name}_Profile`)},#${origin2D},${fmtNum(this.toModelLen(lengthM))},${fmtNum(this.toModelLen(opts.thickness))}`,
    );
    const solid = this.addRaw(
      "IFCEXTRUDEDAREASOLID",
      `#${profile},#${origin3D},#${dirZ},${fmtNum(this.toModelLen(opts.height))}`,
    );
    const shapeRep = this.addRaw("IFCSHAPEREPRESENTATION", `#${ctx},'Body','SweptSolid',(#${solid})`);
    const prodShape = this.addRaw("IFCPRODUCTDEFINITIONSHAPE", `$,$,(#${shapeRep})`);

    const predefined = (opts.predefinedType ?? "STANDARD").toUpperCase();
    const wallId = this.addRaw(
      "IFCWALL",
      `${escapeSpfStr(generateIfcGuid())},#${oh},${escapeSpfStr(opts.name)},$,$,#${wallPlace},#${prodShape},$,.${predefined}.`,
    );

    this.appendRelatedToRel("IFCRELCONTAINEDINSPATIALSTRUCTURE", 5, 4, opts.storeyId, wallId);

    if (opts.fireRating !== undefined) {
      this.setProperty(wallId, "Pset_WallCommon", "FireRating", opts.fireRating, "IFCLABEL");
    }
    if (opts.isExternal !== undefined) {
      this.setProperty(wallId, "Pset_WallCommon", "IsExternal", opts.isExternal, "IFCBOOLEAN");
    }
    if (opts.material) {
      this.assignMaterial(wallId, opts.material);
    }

    return wallId;
  }

  /** Adds a rectangular `IFCSLAB` inside `storeyId`, returning its `#id`. */
  addSlab(opts: AddIfcSlabOptions): number {
    const { oh, ctx, dirZ, origin3D, origin2D } = this.ensureSharedGeometryContext();
    const storeyPlace = this.getEntityPlacementId(opts.storeyId);
    const cx = opts.origin[0] + opts.width * 0.5;
    const cy = opts.origin[1] + opts.depth * 0.5;
    const cz = opts.origin[2];

    const pt = this.addRaw(
      "IFCCARTESIANPOINT",
      `(${fmtNum(this.toModelLen(cx))},${fmtNum(this.toModelLen(cy))},${fmtNum(this.toModelLen(cz))})`,
    );
    const ax = this.addRaw("IFCAXIS2PLACEMENT3D", `#${pt},$,$`);
    const slabPlace = this.addRaw("IFCLOCALPLACEMENT", `${storeyPlace ? `#${storeyPlace}` : "$"},#${ax}`);

    const profile = this.addRaw(
      "IFCRECTANGLEPROFILEDEF",
      `.AREA.,${escapeSpfStr(`${opts.name}_Profile`)},#${origin2D},${fmtNum(this.toModelLen(opts.width))},${fmtNum(this.toModelLen(opts.depth))}`,
    );
    const solid = this.addRaw(
      "IFCEXTRUDEDAREASOLID",
      `#${profile},#${origin3D},#${dirZ},${fmtNum(this.toModelLen(opts.thickness))}`,
    );
    const shapeRep = this.addRaw("IFCSHAPEREPRESENTATION", `#${ctx},'Body','SweptSolid',(#${solid})`);
    const prodShape = this.addRaw("IFCPRODUCTDEFINITIONSHAPE", `$,$,(#${shapeRep})`);

    const predefined = opts.predefinedType ?? "FLOOR";
    const slabId = this.addRaw(
      "IFCSLAB",
      `${escapeSpfStr(generateIfcGuid())},#${oh},${escapeSpfStr(opts.name)},$,$,#${slabPlace},#${prodShape},$,.${predefined}.`,
    );
    this.appendRelatedToRel("IFCRELCONTAINEDINSPATIALSTRUCTURE", 5, 4, opts.storeyId, slabId);
    return slabId;
  }

  /** Adds an `IFCOPENINGELEMENT` + `IFCRELVOIDSELEMENT` carving an opening in `hostElementId`. */
  addOpening(opts: AddIfcOpeningOptions): number {
    const { oh, ctx, dirZ, origin3D, origin2D } = this.ensureSharedGeometryContext();
    const hostPlace = this.getEntityPlacementId(opts.hostElementId);
    const pt = this.addRaw(
      "IFCCARTESIANPOINT",
      `(${fmtNum(this.toModelLen(opts.offsetAlongHost))},0.,${fmtNum(this.toModelLen(opts.sillHeight))})`,
    );
    const ax = this.addRaw("IFCAXIS2PLACEMENT3D", `#${pt},$,$`);
    const openPlace = this.addRaw("IFCLOCALPLACEMENT", `${hostPlace ? `#${hostPlace}` : "$"},#${ax}`);
    const thicknessM = opts.thickness ?? 0.5;
    const profile = this.addRaw(
      "IFCRECTANGLEPROFILEDEF",
      `.AREA.,${escapeSpfStr(`${opts.name}_Profile`)},#${origin2D},${fmtNum(this.toModelLen(opts.width))},${fmtNum(this.toModelLen(thicknessM))}`,
    );
    const solid = this.addRaw(
      "IFCEXTRUDEDAREASOLID",
      `#${profile},#${origin3D},#${dirZ},${fmtNum(this.toModelLen(opts.height))}`,
    );
    const shapeRep = this.addRaw("IFCSHAPEREPRESENTATION", `#${ctx},'Body','SweptSolid',(#${solid})`);
    const prodShape = this.addRaw("IFCPRODUCTDEFINITIONSHAPE", `$,$,(#${shapeRep})`);

    const openingId = this.addRaw(
      "IFCOPENINGELEMENT",
      `${escapeSpfStr(generateIfcGuid())},#${oh},${escapeSpfStr(opts.name)},$,$,#${openPlace},#${prodShape},$,.OPENING.`,
    );
    this.addRaw(
      "IFCRELVOIDSELEMENT",
      `${escapeSpfStr(generateIfcGuid())},#${oh},$,$,#${opts.hostElementId},#${openingId}`,
    );
    return openingId;
  }

  /** Adds an `IFCDOOR` filling `openingId` via `IFCRELFILLSELEMENT`. */
  addDoor(opts: AddIfcOpeningFillOptions): number {
    return this.addOpeningFill("IFCDOOR", opts, ".DOOR.,.SINGLE_SWING_LEFT.,$");
  }

  /** Adds an `IFCWINDOW` filling `openingId` via `IFCRELFILLSELEMENT`. */
  addWindow(opts: AddIfcOpeningFillOptions): number {
    return this.addOpeningFill("IFCWINDOW", opts, ".WINDOW.,.SINGLE_PANEL.,$");
  }

  private addOpeningFill(
    ifcType: "IFCDOOR" | "IFCWINDOW",
    opts: AddIfcOpeningFillOptions,
    trailingEnums: string,
  ): number {
    const { oh, ctx, dirZ, origin3D, origin2D } = this.ensureSharedGeometryContext();
    const openingPlace = this.getEntityPlacementId(opts.openingId);
    const fillPlace = this.addRaw("IFCLOCALPLACEMENT", `${openingPlace ? `#${openingPlace}` : "$"},#${origin3D}`);
    const thicknessM = ifcType === "IFCDOOR" ? 0.05 : 0.04;

    const profile = this.addRaw(
      "IFCRECTANGLEPROFILEDEF",
      `.AREA.,${escapeSpfStr(`${opts.name}_Profile`)},#${origin2D},${fmtNum(this.toModelLen(opts.width))},${fmtNum(this.toModelLen(thicknessM))}`,
    );
    const solid = this.addRaw(
      "IFCEXTRUDEDAREASOLID",
      `#${profile},#${origin3D},#${dirZ},${fmtNum(this.toModelLen(opts.height))}`,
    );
    const shapeRep = this.addRaw("IFCSHAPEREPRESENTATION", `#${ctx},'Body','SweptSolid',(#${solid})`);
    const prodShape = this.addRaw("IFCPRODUCTDEFINITIONSHAPE", `$,$,(#${shapeRep})`);

    const fillId = this.addRaw(
      ifcType,
      `${escapeSpfStr(generateIfcGuid())},#${oh},${escapeSpfStr(opts.name)},$,$,#${fillPlace},#${prodShape},$,${fmtNum(this.toModelLen(opts.height))},${fmtNum(this.toModelLen(opts.width))},${trailingEnums}`,
    );
    this.addRaw("IFCRELFILLSELEMENT", `${escapeSpfStr(generateIfcGuid())},#${oh},$,$,#${opts.openingId},#${fillId}`);
    this.appendRelatedToRel("IFCRELCONTAINEDINSPATIALSTRUCTURE", 5, 4, opts.storeyId, fillId);
    return fillId;
  }

  /** Sets or updates a property value on `elementId` under `psetName`, creating Psets if absent. */
  setProperty(
    elementId: number,
    psetName: string,
    propName: string,
    value: string | number | boolean,
    valueType?: string,
  ): void {
    const res = updateIfcPropertyValue(this.toSpf(), elementId, psetName, propName, value, valueType);
    this.loadSpfText(res.text);
  }

  /** Associates a material name (`IFCMATERIAL` + `IFCRELASSOCIATESMATERIAL`) with `elementId`. */
  assignMaterial(elementId: number, materialName: string): void {
    const { oh } = this.ensureSharedGeometryContext();
    let matId: number | null = null;
    for (const ent of this.entities.values()) {
      if (ent.type === "IFCMATERIAL") {
        const args = parseSpfArgs(ent.rawArgs);
        if (args[0] && args[0].kind === "string" && args[0].value === materialName) {
          matId = ent.id;
          break;
        }
      }
    }
    if (matId === null) {
      matId = this.addRaw("IFCMATERIAL", `${escapeSpfStr(materialName)},$,$`);
    }
    this.addRaw("IFCRELASSOCIATESMATERIAL", `${escapeSpfStr(generateIfcGuid())},#${oh},$,$,(#${elementId}),#${matId}`);
  }

  /** Removes `entityId` and prunes dangling references to it from `IFCREL*` relationships. */
  deleteEntity(entityId: number): boolean {
    if (!this.entities.has(entityId)) return false;
    this.entities.delete(entityId);

    const toDeleteRels: number[] = [];
    for (const ent of this.entities.values()) {
      if (!ent.type.startsWith("IFCREL")) continue;
      const rawSplit = splitSpfArgs(ent.rawArgs);
      const parsed = parseSpfArgs(ent.rawArgs);
      let dropRel = false;
      let mutated = false;

      for (let i = 0; i < parsed.length; i++) {
        const p = parsed[i]!;
        if (p && p.kind === "ref" && p.id === entityId) {
          dropRel = true;
          break;
        }
        if (p && p.kind === "list") {
          const filtered = p.items.filter((item) => !containsRefInParam(item, entityId));
          if (filtered.length !== p.items.length) {
            if (filtered.length === 0) {
              dropRel = true;
              break;
            }
            rawSplit[i] = `(${filtered.map(formatParamValue).join(",")})`;
            mutated = true;
          }
        }
      }

      if (dropRel) {
        toDeleteRels.push(ent.id);
      } else if (mutated) {
        ent.rawArgs = rawSplit.join(",");
      }
    }

    for (const relId of toDeleteRels) {
      this.entities.delete(relId);
    }
    return true;
  }

  /** Serializes the model to a canonical ISO 10303-21 STEP Physical File string. */
  toSpf(): string {
    const desc =
      this.header.descriptions.length > 0 ? this.header.descriptions : ["ViewDefinition [CoordinationView_V2.0]"];
    const descList = `(${desc.map(escapeSpfStr).join(",")})`;
    const impl = escapeSpfStr(this.header.implementationLevel ?? "2;1");
    const fileName = escapeSpfStr(this.header.fileName ?? "model.ifc");
    const ts = escapeSpfStr(this.header.timeStamp ?? "2026-01-01T00:00:00");
    const author = escapeSpfStr(this.header.author ?? "ModelScript");
    const org = escapeSpfStr(this.header.organization ?? "ModelScript");
    const pre = escapeSpfStr(this.header.preprocessorVersion ?? "ModelScript IFC SDK");
    const orig = escapeSpfStr(this.header.originatingSystem ?? "ModelScript");
    const auth = escapeSpfStr(this.header.authorization ?? "");
    const lines: string[] = [
      "ISO-10303-21;",
      "HEADER;",
      `FILE_DESCRIPTION(${descList},${impl});`,
      `FILE_NAME(${fileName},${ts},(${author}),(${org}),${pre},${orig},${auth});`,
      `FILE_SCHEMA((${escapeSpfStr(this.schema)}));`,
      "ENDSEC;",
      "DATA;",
    ];
    for (const ent of this.entities.values()) {
      lines.push(`#${ent.id}=${ent.type}(${ent.rawArgs});`);
    }
    lines.push("ENDSEC;", "END-ISO-10303-21;", "");
    return lines.join("\n");
  }
}
