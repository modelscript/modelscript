// SPDX-License-Identifier: AGPL-3.0-or-later

export {
  emitTypeScriptSchemaModule,
  parseExpressSchema,
  type ExpressAggregationKind,
  type ExpressCollectionSpec,
  type ExpressDeriveAttribute,
  type ExpressEntityAttribute,
  type ExpressEntityDecl,
  type ExpressInverseAttribute,
  type ExpressSchemaAst,
  type ExpressTypeDecl,
  type ExpressTypeRef,
  type ExpressUniqueRule,
  type ExpressWhereRule,
} from "./express-parser.js";
export {
  IFC4X3_EXTENDED_ENTITIES,
  IFC_COMBINED_SCHEMA_ENTITIES,
  evaluateExpressWhereRules,
  getExtendedAttributes,
  isExtendedSubtypeOf,
} from "./ifc4x3-catalog.js";
