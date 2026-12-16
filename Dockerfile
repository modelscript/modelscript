# ==============================================================================
# Unified multi-stage Dockerfile for ModelScript & ModelScript Network services.
# Named targets: api-ee (api), api-ce, web, web-flagship, cli-ee (cli), cli-ce, appliance.
# Usage: docker compose build (targets configured in docker-compose.yml)
#
# Optimization: Set PREBUILT=true when the build context already contains
# compiled dist/ directories (e.g. from CI). This skips TypeScript compilation
# and linting inside Docker, cutting build time significantly.
# ==============================================================================

ARG PREBUILT=false
ARG BUNDLE_WEBLLM_MODELS=false

# ---- Shared Alpine base with native build tools ----
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS deps
RUN apk add --no-cache python3 make g++ zip unzip && corepack enable
ENV NODE_OPTIONS="--max-old-space-size=8192" \
    PNPM_HOME="/pnpm"
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./

# Apps & Enterprise Edition manifests
COPY apps/api/package.json apps/api/
COPY apps/cli/package.json apps/cli/
COPY apps/docs/package.json apps/docs/
COPY apps/ide/github-fs/package.json apps/ide/github-fs/
COPY apps/ide/package.json apps/ide/
COPY apps/web/package.json apps/web/
COPY ee/package.json ee/

# Packages manifests
COPY packages/api-types/package.json packages/api-types/
COPY packages/cad/package.json packages/cad/
COPY packages/cad-viewer/package.json packages/cad-viewer/
COPY packages/canvas/package.json packages/canvas/
COPY packages/compiler/package.json packages/compiler/
COPY packages/design-tokens/package.json packages/design-tokens/
COPY packages/diagram/package.json packages/diagram/
COPY packages/dsl/package.json packages/dsl/
COPY packages/eda/package.json packages/eda/
COPY packages/pdk/package.json packages/pdk/
COPY packages/editor/package.json packages/editor/
COPY packages/editor-dev/package.json packages/editor-dev/
COPY packages/embed/package.json packages/embed/
COPY packages/examples/drone-chassis/package.json packages/examples/drone-chassis/
COPY packages/examples/pscad-microgrid/package.json packages/examples/pscad-microgrid/
COPY packages/examples/telecom-co-microgrid/package.json packages/examples/telecom-co-microgrid/
COPY packages/exchange/package.json packages/exchange/
COPY packages/formal/package.json packages/formal/
COPY packages/ontology/package.json packages/ontology/
COPY packages/ml/package.json packages/ml/
COPY packages/scada/package.json packages/scada/
COPY packages/ide/package.json packages/ide/
COPY packages/ide-packager/package.json packages/ide-packager/
COPY packages/lsp/package.json packages/lsp/
COPY packages/manufacturing/package.json packages/manufacturing/
COPY packages/mcp/package.json packages/mcp/
COPY packages/react/package.json packages/react/
COPY packages/reservoir/package.json packages/reservoir/
COPY packages/rlvr-core/package.json packages/rlvr-core/
COPY packages/webgpu-slm/package.json packages/webgpu-slm/
COPY packages/native/package.json packages/native/
COPY packages/rotunda/package.json packages/rotunda/
COPY packages/runtime/package.json packages/runtime/
COPY packages/sdk/package.json packages/sdk/
COPY packages/simulate/package.json packages/simulate/
COPY packages/solve/package.json packages/solve/
COPY packages/wasm-core/package.json packages/wasm-core/

# Languages manifests
COPY languages/a2l/package.json languages/a2l/
COPY languages/adams/package.json languages/adams/
COPY languages/ampl/package.json languages/ampl/
COPY languages/antimony/package.json languages/antimony/
COPY languages/asam-osi/package.json languages/asam-osi/
COPY languages/asm/package.json languages/asm/
COPY languages/aspen/package.json languages/aspen/
COPY languages/atp/package.json languages/atp/
COPY languages/automationml/package.json languages/automationml/
COPY languages/autosar/package.json languages/autosar/
COPY languages/batchml/package.json languages/batchml/
COPY languages/bngl/package.json languages/bngl/
COPY languages/c/package.json languages/c/
COPY languages/c37118/package.json languages/c37118/
COPY languages/can-dbc/package.json languages/can-dbc/
COPY languages/cantera/package.json languages/cantera/
COPY languages/ccsds/package.json languages/ccsds/
COPY languages/cellml/package.json languages/cellml/
COPY languages/cfd/package.json languages/cfd/
COPY languages/cgmes/package.json languages/cgmes/
COPY languages/cmg/package.json languages/cmg/
COPY languages/comtrade/package.json languages/comtrade/
COPY languages/csv/package.json languages/csv/
COPY languages/cyme/package.json languages/cyme/
COPY languages/dexpi/package.json languages/dexpi/
COPY languages/dicom-rt/package.json languages/dicom-rt/
COPY languages/dnp3/package.json languages/dnp3/
COPY languages/easy5/package.json languages/easy5/
COPY languages/eclipse/package.json languages/eclipse/
COPY languages/energyplus/package.json languages/energyplus/
COPY languages/epanet/package.json languages/epanet/
COPY languages/fea/package.json languages/fea/
COPY languages/febio/package.json languages/febio/
COPY languages/fiber/package.json languages/fiber/
COPY languages/fortran/package.json languages/fortran/
COPY languages/genbank/package.json languages/genbank/
COPY languages/gensys/package.json languages/gensys/
COPY languages/gproms/package.json languages/gproms/
COPY languages/gridlabd/package.json languages/gridlabd/
COPY languages/gtfs/package.json languages/gtfs/
COPY languages/gtsuite/package.json languages/gtsuite/
COPY languages/hec-hms/package.json languages/hec-hms/
COPY languages/hec-ras/package.json languages/hec-ras/
COPY languages/ibis/package.json languages/ibis/
COPY languages/iec104/package.json languages/iec104/
COPY languages/ifc/package.json languages/ifc/
COPY languages/igtl/package.json languages/igtl/
COPY languages/intersect/package.json languages/intersect/
COPY languages/jsbsim/package.json languages/jsbsim/
COPY languages/kbl/package.json languages/kbl/
COPY languages/kicad/package.json languages/kicad/
COPY languages/atopile/package.json languages/atopile/
COPY languages/landgem/package.json languages/landgem/
COPY languages/lammps/package.json languages/lammps/
COPY languages/las/package.json languages/las/
COPY languages/lin-ldf/package.json languages/lin-ldf/
COPY languages/lps/package.json languages/lps/
COPY languages/magicdraw/package.json languages/magicdraw/
COPY languages/matpower/package.json languages/matpower/
COPY languages/mcap/package.json languages/mcap/
COPY languages/mdf4/package.json languages/mdf4/
COPY languages/mlxtran/package.json languages/mlxtran/
COPY languages/modelica/package.json languages/modelica/
COPY languages/modelscript/package.json languages/modelscript/
COPY languages/modflow/package.json languages/modflow/
COPY languages/nexus/package.json languages/nexus/
COPY languages/nifti/package.json languages/nifti/
COPY languages/nmodl/package.json languages/nmodl/
COPY languages/nmtran/package.json languages/nmtran/
COPY languages/ocpp/package.json languages/ocpp/
COPY languages/olga/package.json languages/olga/
COPY languages/oneliner/package.json languages/oneliner/
COPY languages/openadr/package.json languages/openadr/
COPY languages/opendrive/package.json languages/opendrive/
COPY languages/opendss/package.json languages/opendss/
COPY languages/openscenario/package.json languages/openscenario/
COPY languages/opensim/package.json languages/opensim/
COPY languages/optical/package.json languages/optical/
COPY languages/oscal/package.json languages/oscal/
COPY languages/owl2/package.json languages/owl2/
COPY languages/pdb/package.json languages/pdb/
COPY languages/pharmml/package.json languages/pharmml/
COPY languages/phreeqc/package.json languages/phreeqc/
COPY languages/plcopen/package.json languages/plcopen/
COPY languages/plscadd/package.json languages/plscadd/
COPY languages/powerfactory/package.json languages/powerfactory/
COPY languages/powerworld/package.json languages/powerworld/
COPY languages/pscad/package.json languages/pscad/
COPY languages/pslf/package.json languages/pslf/
COPY languages/psse/package.json languages/psse/
COPY languages/pypsa/package.json languages/pypsa/
COPY languages/qif/package.json languages/qif/
COPY languages/ran/package.json languages/ran/
COPY languages/relap5/package.json languages/relap5/
COPY languages/reqif/package.json languages/reqif/
COPY languages/rocets/package.json languages/rocets/
COPY languages/rtds/package.json languages/rtds/
COPY languages/sbml/package.json languages/sbml/
COPY languages/sbol/package.json languages/sbol/
COPY languages/scad/package.json languages/scad/
COPY languages/scl/package.json languages/scl/
COPY languages/sedml/package.json languages/sedml/
COPY languages/sel/package.json languages/sel/
COPY languages/sima/package.json languages/sima/
COPY languages/simpack/package.json languages/simpack/
COPY languages/simulink/package.json languages/simulink/
COPY languages/smiles/package.json languages/smiles/
COPY languages/sparql/package.json languages/sparql/
COPY languages/spice/package.json languages/spice/
COPY languages/ssp/package.json languages/ssp/
COPY languages/step/package.json languages/step/
COPY languages/swmm/package.json languages/swmm/
COPY languages/sysml2/package.json languages/sysml2/
COPY languages/three-mf/package.json languages/three-mf/
COPY languages/tnavigator/package.json languages/tnavigator/
COPY languages/topas/package.json languages/topas/
COPY languages/touchstone/package.json languages/touchstone/
COPY languages/tough/package.json languages/tough/
COPY languages/twentysim/package.json languages/twentysim/
COPY languages/urdf/package.json languages/urdf/
COPY languages/usd/package.json languages/usd/
COPY languages/vec/package.json languages/vec/
COPY languages/verilog-a/package.json languages/verilog-a/
COPY languages/waterml/package.json languages/waterml/
COPY languages/wireviz/package.json languages/wireviz/
COPY languages/allotrope/package.json languages/allotrope/
COPY languages/autoprotocol/package.json languages/autoprotocol/
COPY languages/cobra/package.json languages/cobra/
COPY languages/dwsim/package.json languages/dwsim/
COPY languages/gromacs/package.json languages/gromacs/
COPY languages/inchi/package.json languages/inchi/
COPY languages/kappa/package.json languages/kappa/
COPY languages/mmcif/package.json languages/mmcif/
COPY languages/physicell/package.json languages/physicell/
COPY languages/thermoml/package.json languages/thermoml/
COPY languages/acsl/package.json languages/acsl/
COPY languages/apdl/package.json languages/apdl/
COPY languages/apt/package.json languages/apt/
COPY languages/cea/package.json languages/cea/
COPY languages/chemkin/package.json languages/chemkin/
COPY languages/cif/package.json languages/cif/
COPY languages/cplex-lp/package.json languages/cplex-lp/
COPY languages/csmp/package.json languages/csmp/
COPY languages/datcom/package.json languages/datcom/
COPY languages/doe2/package.json languages/doe2/
COPY languages/dxf/package.json languages/dxf/
COPY languages/dynamo/package.json languages/dynamo/
COPY languages/edif/package.json languages/edif/
COPY languages/esl/package.json languages/esl/
COPY languages/esterel/package.json languages/esterel/
COPY languages/fits/package.json languages/fits/
COPY languages/gams/package.json languages/gams/
COPY languages/gaussian/package.json languages/gaussian/
COPY languages/gcode/package.json languages/gcode/
COPY languages/gdsii/package.json languages/gdsii/
COPY languages/gerber/package.json languages/gerber/
COPY languages/gpss/package.json languages/gpss/
COPY languages/hec1/package.json languages/hec1/
COPY languages/hec2/package.json languages/hec2/
COPY languages/ieee-cdf/package.json languages/ieee-cdf/
COPY languages/iges/package.json languages/iges/
COPY languages/lsdyna/package.json languages/lsdyna/
COPY languages/lustre/package.json languages/lustre/
COPY languages/mcnp/package.json languages/mcnp/
COPY languages/melcor/package.json languages/melcor/
COPY languages/molfile/package.json languages/molfile/
COPY languages/mps/package.json languages/mps/
COPY languages/nec2/package.json languages/nec2/
COPY languages/plot3d/package.json languages/plot3d/
COPY languages/scale/package.json languages/scale/
COPY languages/sdl/package.json languages/sdl/
COPY languages/segy/package.json languages/segy/
COPY languages/simscript/package.json languages/simscript/
COPY languages/sinda/package.json languages/sinda/
COPY languages/slam/package.json languages/slam/
COPY languages/trasys/package.json languages/trasys/
COPY languages/trnsys/package.json languages/trnsys/
COPY languages/verilog/package.json languages/verilog/
COPY languages/vhdl/package.json languages/vhdl/
COPY languages/arinc429/package.json languages/arinc429/
COPY languages/asn1/package.json languages/asn1/
COPY languages/bufr/package.json languages/bufr/
COPY languages/endf6/package.json languages/endf6/
COPY languages/grib/package.json languages/grib/
COPY languages/hdf4/package.json languages/hdf4/
COPY languages/ihex/package.json languages/ihex/
COPY languages/irig106/package.json languages/irig106/
COPY languages/iucr-cif/package.json languages/iucr-cif/
COPY languages/jcamp-dx/package.json languages/jcamp-dx/
COPY languages/jedec/package.json languages/jedec/
COPY languages/nasa-cdf/package.json languages/nasa-cdf/
COPY languages/netcdf/package.json languages/netcdf/
COPY languages/nmea0183/package.json languages/nmea0183/
COPY languages/obj/package.json languages/obj/
COPY languages/rinex/package.json languages/rinex/
COPY languages/srec/package.json languages/srec/
COPY languages/stl/package.json languages/stl/
COPY languages/usgs-dem/package.json languages/usgs-dem/
COPY languages/bibtex/package.json languages/bibtex/
COPY languages/cidoc-crm/package.json languages/cidoc-crm/
COPY languages/conllu/package.json languages/conllu/
COPY languages/edtf/package.json languages/edtf/
COPY languages/harris-matrix/package.json languages/harris-matrix/
COPY languages/iiif/package.json languages/iiif/
COPY languages/mei/package.json languages/mei/
COPY languages/tei/package.json languages/tei/
COPY languages/cldf/package.json languages/cldf/
COPY languages/cqp/package.json languages/cqp/
COPY languages/cts/package.json languages/cts/
COPY languages/ead3/package.json languages/ead3/
COPY languages/elan/package.json languages/elan/
COPY languages/fountain/package.json languages/fountain/
COPY languages/gedcom/package.json languages/gedcom/
COPY languages/humdrum/package.json languages/humdrum/
COPY languages/lpf/package.json languages/lpf/
COPY languages/tagml/package.json languages/tagml/
COPY languages/abc/package.json languages/abc/
COPY languages/annisql/package.json languages/annisql/
COPY languages/citygml/package.json languages/citygml/
COPY languages/eac-cpf/package.json languages/eac-cpf/
COPY languages/lilypond/package.json languages/lilypond/
COPY languages/lmnl/package.json languages/lmnl/
COPY languages/mods/package.json languages/mods/
COPY languages/musicxml/package.json languages/musicxml/
COPY languages/ontolex/package.json languages/ontolex/
COPY languages/ris/package.json languages/ris/
COPY languages/textgrid/package.json languages/textgrid/
COPY languages/ada/package.json languages/ada/
COPY languages/algol60/package.json languages/algol60/
COPY languages/apl/package.json languages/apl/
COPY languages/ascend/package.json languages/ascend/
COPY languages/avl/package.json languages/avl/
COPY languages/blif/package.json languages/blif/
COPY languages/bondgraph/package.json languages/bondgraph/
COPY languages/csound/package.json languages/csound/
COPY languages/excellon/package.json languages/excellon/
COPY languages/fasta/package.json languages/fasta/
COPY languages/forth/package.json languages/forth/
COPY languages/gamess/package.json languages/gamess/
COPY languages/gasp4/package.json languages/gasp4/
COPY languages/hpgl/package.json languages/hpgl/
COPY languages/idl/package.json languages/idl/
COPY languages/lef-def/package.json languages/lef-def/
COPY languages/lisp/package.json languages/lisp/
COPY languages/matlab/package.json languages/matlab/
COPY languages/mimic/package.json languages/mimic/
COPY languages/omola/package.json languages/omola/
COPY languages/origen/package.json languages/origen/
COPY languages/palasm/package.json languages/palasm/
COPY languages/pds3/package.json languages/pds3/
COPY languages/plankalkul/package.json languages/plankalkul/
COPY languages/sap/package.json languages/sap/
COPY languages/scpi/package.json languages/scpi/
COPY languages/sdf/package.json languages/sdf/
COPY languages/simula67/package.json languages/simula67/
COPY languages/spice-kernels/package.json languages/spice-kernels/
COPY languages/strudl/package.json languages/strudl/
COPY languages/tle/package.json languages/tle/
COPY languages/vtk/package.json languages/vtk/
COPY languages/zemax/package.json languages/zemax/
COPY languages/zener/package.json languages/zener/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --ignore-scripts && pnpm rebuild better-sqlite3

# ==============================================================================
# IDE Assets & WebLLM Weights (optional; skipped by default when BUNDLE_WEBLLM_MODELS=false)
# ==============================================================================
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS download-model-true
RUN apk add --no-cache curl bash
WORKDIR /app/apps/ide
COPY apps/ide/scripts/download-model.sh scripts/download-model.sh
RUN bash scripts/download-model.sh

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS download-model-false
RUN mkdir -p /app/apps/ide/models

FROM download-model-${BUNDLE_WEBLLM_MODELS} AS download-model

FROM deps AS build-ide-false
COPY scripts scripts
COPY packages packages
COPY languages languages
COPY apps/ide apps/ide
RUN npx nx build @modelscript/ide

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS build-ide-true
WORKDIR /app
COPY apps/ide/dist apps/ide/dist
COPY apps/ide/vscode-web apps/ide/vscode-web
COPY apps/ide/github-fs apps/ide/github-fs

FROM build-ide-${PREBUILT} AS build-ide

# ==============================================================================
# API (Enterprise Edition & Community Edition targets with integrated IDE host)
# ==============================================================================
FROM deps AS build-api-false
COPY scripts scripts
COPY packages packages
COPY languages languages
COPY ee ee
COPY apps/api apps/api
RUN npx nx run-many -t build --projects=@modelscript/ee,@modelscript/embed,@modelscript/api


FROM deps AS build-api-true
COPY scripts scripts
COPY packages packages
COPY languages languages
COPY ee ee
COPY apps/api apps/api

FROM build-api-${PREBUILT} AS build-api

# ---- Community Edition API (physically excludes proprietary /app/ee) ----
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS api-ce
RUN apk add --no-cache tini bash git
WORKDIR /app
RUN mkdir -p /app/apps/api/data/libraries /app/apps/api/data/backups /app/apps/api/data/ofac /app/apps/api/data/uploads /app/apps/api/uploads /app/data/uploads /app/apps/api/public/thumbnails /app/apps/api/storage /tmp/sim-jobs /run/msx-broker \
  && chown -R node:node /app /tmp/sim-jobs /run/msx-broker
COPY --from=deps --chown=node:node /app/package.json /app/pnpm-lock.yaml ./
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build-api --chown=node:node /app/scripts scripts
COPY --from=build-api --chown=node:node /app/packages packages
COPY --from=build-api --chown=node:node /app/languages languages
COPY --from=build-api --chown=node:node /app/apps/api apps/api
COPY --chown=node:node apps/web/public/avatars apps/api/public/avatars
COPY --chown=node:node apps/web/public/banners apps/api/public/banners
COPY --from=build-ide --chown=node:node /app/apps/ide/dist apps/ide/dist
COPY --from=build-ide --chown=node:node /app/apps/ide/vscode-web apps/ide/vscode-web
COPY --from=build-ide --chown=node:node /app/apps/ide/github-fs apps/ide/github-fs
COPY --from=download-model --chown=node:node /app/apps/ide/models apps/ide/models
RUN rm -rf /app/ee /app/node_modules/@modelscript/ee
USER node
EXPOSE 3001
ENV NODE_ENV=production \
    MSX_EDITION=ce \
    DATA_DIR=/app/apps/api/data \
    UPLOAD_DIR=/app/apps/api/uploads \
    DB_PATH=/app/apps/api/data/modelscript.db \
    STORAGE_DIR=/app/apps/api/storage \
    GIT_CACHE_DIR=/app/apps/api/data/git-cache \
    STATIC_IDE_DIR=/app/apps/ide/dist
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://127.0.0.1:3001/health/ready || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "apps/api/dist/main.js"]

# ---- Enterprise Edition API (bundles /app/ee with Ed25519 license enforcement) ----
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS api-ee
RUN apk add --no-cache tini bash git
WORKDIR /app
RUN mkdir -p /app/apps/api/data/libraries /app/apps/api/data/backups /app/apps/api/data/ofac /app/apps/api/data/uploads /app/apps/api/uploads /app/data/uploads /app/apps/api/public/thumbnails /app/apps/api/storage /tmp/sim-jobs /run/msx-broker \
  && chown -R node:node /app /tmp/sim-jobs /run/msx-broker
COPY --from=deps --chown=node:node /app/package.json /app/pnpm-lock.yaml ./
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build-api --chown=node:node /app/scripts scripts
COPY --from=build-api --chown=node:node /app/packages packages
COPY --from=build-api --chown=node:node /app/languages languages
COPY --from=build-api --chown=node:node /app/ee ee
COPY --from=build-api --chown=node:node /app/apps/api apps/api
COPY --chown=node:node apps/web/public/avatars apps/api/public/avatars
COPY --chown=node:node apps/web/public/banners apps/api/public/banners
COPY --from=build-ide --chown=node:node /app/apps/ide/dist apps/ide/dist
COPY --from=build-ide --chown=node:node /app/apps/ide/vscode-web apps/ide/vscode-web
COPY --from=build-ide --chown=node:node /app/apps/ide/github-fs apps/ide/github-fs
COPY --from=download-model --chown=node:node /app/apps/ide/models apps/ide/models
USER node
EXPOSE 3001
ENV NODE_ENV=production \
    MSX_EDITION=ee \
    MSX_LICENSE_ENFORCE=true \
    DATA_DIR=/app/apps/api/data \
    UPLOAD_DIR=/app/apps/api/uploads \
    DB_PATH=/app/apps/api/data/modelscript.db \
    STORAGE_DIR=/app/apps/api/storage \
    GIT_CACHE_DIR=/app/apps/api/data/git-cache \
    STATIC_IDE_DIR=/app/apps/ide/dist
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://127.0.0.1:3001/health/ready || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "apps/api/dist/main.js"]

FROM api-ee AS api

# ---- Privilege-separated msx-broker sidecar (zero npm deps, integrity/auth/outbound only) ----
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS broker
RUN apk add --no-cache tini
WORKDIR /app
RUN mkdir -p /app/broker /app/util /run/msx-broker && printf '{"type":"module"}\n' > /app/package.json && chown -R node:node /app /run/msx-broker
COPY --from=build-api --chown=node:node /app/apps/api/dist/broker/server.js /app/broker/server.js
COPY --from=build-api --chown=node:node /app/apps/api/dist/util/logger.js /app/util/logger.js
USER node
ENV NODE_ENV=production \
    MSX_BROKER_SOCKET=/run/msx-broker/broker.sock
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD test -S /run/msx-broker/broker.sock || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "/app/broker/server.js"]

# ==============================================================================
# Web SPA (Platform-only for local / federated / corporate) &
# Flagship Web + Unified Docs/Landing/Blog Portal (modelscript.org + modelscript.net)
# ==============================================================================
FROM deps AS build-web-false
ARG VITE_APP_RELEASE=prod
COPY scripts scripts
COPY packages packages
COPY languages languages
COPY apps/web apps/web
RUN VITE_ENABLE_ALL_FEATURE_FLAGS=false VITE_APP_RELEASE=${VITE_APP_RELEASE} npx nx run @modelscript/web:build

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS build-web-true
WORKDIR /app
COPY apps/web/dist apps/web/dist

FROM build-web-${PREBUILT} AS build-web

# Platform-only Web SPA image (local / federated / corporate — jumps straight into social platform)
FROM nginxinc/nginx-unprivileged:alpine@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e AS web
COPY --from=build-web /app/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
USER 101
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://127.0.0.1:3000/healthz || exit 1

# Flagship Docs / Landing Page / Blog build (ONLY built for flagship web-flagship target)
FROM deps AS build-docs-false
RUN apk add --no-cache chromium ttf-freefont
COPY scripts scripts
COPY packages packages
COPY languages languages
COPY apps/docs apps/docs
RUN npx nx run @modelscript/docs:build \
    && pnpm --filter @modelscript/docs run build:pdf \
    && cp apps/docs/docs/public/modelscript-reference-manual.pdf apps/docs/docs/.vitepress/dist/modelscript-reference-manual.pdf

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS build-docs-true
WORKDIR /app
COPY apps/docs/docs/.vitepress/dist apps/docs/docs/.vitepress/dist

FROM build-docs-${PREBUILT} AS build-docs

# Flagship Web image (serves landing page/docs/blog on modelscript.org & social platform/registry on modelscript.net)
FROM web AS web-flagship
COPY --from=build-docs /app/apps/docs/docs/.vitepress/dist /usr/share/nginx/docs

# ==============================================================================
# CLI / GitLab CI Runner (Enterprise Edition & Community Edition targets)
# ==============================================================================
FROM deps AS build-cli-false
COPY scripts scripts
COPY packages packages
COPY languages languages
COPY ee ee
COPY apps/cli apps/cli
RUN npx nx run-many -t build --projects=@modelscript/ee,@modelscript/cli


FROM deps AS build-cli-true
COPY packages packages
COPY languages languages
COPY ee ee
COPY apps/cli apps/cli

FROM build-cli-${PREBUILT} AS build-cli

# ---- Community Edition CLI (physically excludes proprietary /app/ee) ----
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS cli-ce
WORKDIR /app
COPY --from=deps /app/package.json /app/pnpm-lock.yaml ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build-cli /app/packages packages
COPY --from=build-cli /app/languages languages
COPY --from=build-cli /app/apps/cli apps/cli
RUN rm -rf /app/ee /app/node_modules/@modelscript/ee
ENV NODE_ENV=production \
    MSX_EDITION=ce
USER node
ENTRYPOINT ["node", "apps/cli/dist/main.js"]

# ---- Enterprise Edition CLI (bundles /app/ee with Ed25519 license enforcement) ----
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS cli-ee
WORKDIR /app
COPY --from=deps /app/package.json /app/pnpm-lock.yaml ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build-cli /app/packages packages
COPY --from=build-cli /app/languages languages
COPY --from=build-cli /app/ee ee
COPY --from=build-cli /app/apps/cli apps/cli
ENV NODE_ENV=production \
    MSX_EDITION=ee \
    MSX_LICENSE_ENFORCE=true
USER node
ENTRYPOINT ["node", "apps/cli/dist/main.js"]

FROM cli-ee AS cli

# ==============================================================================
# Hardened Enterprise Intranet Appliance (Single Container for Regulated Utilities)
# ==============================================================================
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS appliance
# gcc + musl-dev are required at runtime for Modelica external C function & FMI native compilation
RUN apk add --no-cache tini bash git gcc musl-dev
WORKDIR /app

# Create unprivileged application user & directories
RUN mkdir -p /app/apps/api/data/libraries /app/apps/api/data/backups /app/apps/api/uploads /app/apps/api/public/thumbnails /app/apps/api/storage /tmp/sim-jobs \
  && chown -R node:node /app /tmp/sim-jobs

COPY --from=deps --chown=node:node /app/package.json /app/pnpm-lock.yaml ./
COPY --from=deps --chown=node:node /app/node_modules ./node_modules

# Copy built API backend & Enterprise Edition (ee/)
COPY --from=build-api --chown=node:node /app/scripts scripts
COPY --from=build-api --chown=node:node /app/packages packages
COPY --from=build-api --chown=node:node /app/languages languages
COPY --from=build-api --chown=node:node /app/ee ee
COPY --from=build-api --chown=node:node /app/apps/api apps/api
COPY --chown=node:node apps/web/public/avatars apps/api/public/avatars
COPY --chown=node:node apps/web/public/banners apps/api/public/banners

# Copy pre-compiled Web SPA assets and IDE workbench (corporate appliance jumps straight into platform)
COPY --from=build-web --chown=node:node /app/apps/web/dist apps/web/dist
COPY --from=build-ide --chown=node:node /app/apps/ide/dist apps/ide/dist
COPY --from=build-ide --chown=node:node /app/apps/ide/vscode-web apps/ide/vscode-web
COPY --from=build-ide --chown=node:node /app/apps/ide/github-fs apps/ide/github-fs
COPY --from=download-model --chown=node:node /app/apps/ide/models apps/ide/models

USER node
EXPOSE 8080

ENV NODE_ENV=production \
    PORT=8080 \
    MSX_EDITION=ee \
    MSX_LICENSE_ENFORCE=true \
    ENTERPRISE_APPLIANCE=true \
    AIRGAP_ENFORCED=true \
    DEPLOYMENT_PRESET=enterprise \
    MODELSCRIPT_TIER=enterprise \
    DATA_DIR=/app/apps/api/data \
    UPLOAD_DIR=/app/apps/api/uploads \
    DB_PATH=/app/apps/api/data/modelscript.db \
    STORAGE_DIR=/app/apps/api/data/libraries \
    GIT_CACHE_DIR=/app/apps/api/data/git-cache \
    STATIC_WEB_DIR=/app/apps/web/dist \
    STATIC_IDE_DIR=/app/apps/ide/dist \
    NODE_OPTIONS="--max-old-space-size=4096"

VOLUME ["/app/apps/api/data", "/app/apps/api/uploads"]

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://127.0.0.1:8080/health/ready || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "apps/api/dist/main.js"]

# ==============================================================================
# Hardened Simulation Runner Sidecar (Zero-Egress / Read-Only Sandbox)
# ==============================================================================
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS sim-runner
# gcc + musl-dev are required at runtime to compile & execute Modelica / FMI C binaries
RUN apk add --no-cache tini bash gcc musl-dev
WORKDIR /app
RUN mkdir -p /app/apps/api/dist/services/hpc /app/apps/api/dist/util /tmp/sim-jobs \
  && chown -R node:node /app /tmp/sim-jobs
COPY --from=build-api --chown=node:node /app/apps/api/package.json apps/api/package.json
COPY --from=build-api --chown=node:node /app/apps/api/dist/services/hpc/sidecar-server.js apps/api/dist/services/hpc/sidecar-server.js
COPY --from=build-api --chown=node:node /app/apps/api/dist/util/logger.js apps/api/dist/util/logger.js
USER node
EXPOSE 3009
ENV NODE_ENV=production \
    PORT=3009 \
    SIM_SIDECAR_PORT=3009 \
    SIM_SIDECAR_SCRATCH_ROOT=/tmp/sim-jobs
HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=3 \
  CMD wget --quiet --tries=1 --spider http://127.0.0.1:3009/health || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "apps/api/dist/services/hpc/sidecar-server.js"]


