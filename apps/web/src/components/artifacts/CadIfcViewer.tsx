// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  CadIfcViewer as BaseCadIfcViewer,
  type CadIfcViewConfig,
  type CadIfcViewerProps,
  type IfcFooterTabItem,
  type IfcViewTab,
} from "@modelscript/editor/workbench/components/ifc/CadIfcViewer";
import React, { useCallback } from "react";
import { useTheme } from "../../theme";
import { CompactTabStrip, FooterTabs, useHasFooterSlot } from "./card/CardFooterSlot";

export type { CadIfcViewConfig, CadIfcViewerProps, IfcFooterTabItem, IfcViewTab };

export const CadIfcViewer: React.FC<CadIfcViewerProps> = (props) => {
  const { theme } = useTheme();
  const hasFooter = useHasFooterSlot();

  const renderTabStrip = useCallback(
    (tabs: IfcFooterTabItem[], activeTab: IfcViewTab, onChangeTab: (id: IfcViewTab) => void) => (
      <FooterTabs
        fallback={
          <CompactTabStrip
            tabs={tabs}
            active={activeTab}
            onChange={(id) => onChangeTab(id as IfcViewTab)}
            ariaLabel="IFC Viewer Tabs"
          />
        }
      >
        <CompactTabStrip
          tabs={tabs}
          active={activeTab}
          onChange={(id) => onChangeTab(id as IfcViewTab)}
          ariaLabel="IFC Viewer Tabs"
        />
      </FooterTabs>
    ),
    [],
  );

  return (
    <BaseCadIfcViewer
      {...props}
      isDark={props.isDark ?? theme === "dark"}
      hasFooterSlot={hasFooter}
      renderTabStrip={renderTabStrip}
    />
  );
};

export default CadIfcViewer;
