// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseQif } from "@modelscript/qif/parser";
import {
  compileScadStepFromSources,
  parseScadSpoolDirectives,
  type CompileStepFromSourcesParams,
  type CompileStepFromSourcesResult,
  type SpoolKinematicsSpec,
} from "@modelscript/scad";

export {
  parseScadSpoolDirectives,
  type CompileStepFromSourcesParams,
  type CompileStepFromSourcesResult,
  type SpoolKinematicsSpec,
};

export function compileStepFromSources(params: CompileStepFromSourcesParams): CompileStepFromSourcesResult {
  return compileScadStepFromSources({ ...params, parseQif });
}
