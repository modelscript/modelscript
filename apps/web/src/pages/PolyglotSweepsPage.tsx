// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { ServerIcon } from "@primer/octicons-react";
import { Button } from "@primer/react";
import React from "react";
import { useNavigate } from "react-router-dom";
import PageHeader from "../components/PageHeader";
import { PolyglotSweepDashboard } from "../components/cloud-sim";
import { usePageTitle } from "../util/title";

const PolyglotSweepsPage: React.FC = () => {
  usePageTitle("Polyglot HPC Sweeps");
  const navigate = useNavigate();

  return (
    <Box display="flex" flexDirection="column" minHeight="100%" width="100%">
      <PageHeader
        title="Polyglot HPC Sweeps"
        icon={<ServerIcon size={18} />}
        subtitle="Sharded multi-domain DoE sweeps, bundle staging, and real-time telemetry"
        back={() => navigate("/jobs")}
        actions={
          <Button size="small" onClick={() => navigate("/jobs")}>
            HPC Queue
          </Button>
        }
      />
      <Box p={3} flex={1}>
        <PolyglotSweepDashboard />
      </Box>
    </Box>
  );
};

export default PolyglotSweepsPage;
