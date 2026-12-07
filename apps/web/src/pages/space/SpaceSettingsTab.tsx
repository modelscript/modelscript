// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { Button, Dialog, Flash, Text } from "@primer/react";
import React from "react";
import { DangerZoneSettingsSection } from "./settings/DangerZoneSettingsSection";
import { GeneralSettingsSection } from "./settings/GeneralSettingsSection";
import { GitVaultSettingsSection } from "./settings/GitVaultSettingsSection";
import { IntegrationsSettingsSection } from "./settings/IntegrationsSettingsSection";
import { MembersSettingsSection } from "./settings/MembersSettingsSection";
import { ModulesSettingsSection } from "./settings/ModulesSettingsSection";
import { PlmGovernanceSettingsSection } from "./settings/PlmGovernanceSettingsSection";
import { SettingsSidebar } from "./settings/SettingsSidebar";
import { SettingsLayout } from "./settings/styles";
import type { SpaceSettingsTabProps } from "./settings/types";
import { useSpaceSettings } from "./settings/useSpaceSettings";

export type { SpaceSettingsTabProps };

export const SpaceSettingsTab: React.FC<SpaceSettingsTabProps> = ({
  detail,
  viewerState,
  myOrgs,
  onSpaceUpdated,
  onMembersUpdated,
  onRefresh,
}) => {
  const { space, preset, members } = detail;
  const settings = useSpaceSettings({
    detail,
    myOrgs,
    onSpaceUpdated,
    onMembersUpdated,
    onRefresh,
  });

  return (
    <SettingsLayout>
      <SettingsSidebar
        activeSection={settings.activeSection}
        memberCount={members.length}
        onSelectSection={settings.setActiveSection}
      />

      <Box display="flex" flexDirection="column" gap={5}>
        {settings.savedMessage && (
          <Flash variant="success" style={{ marginBottom: "8px" }}>
            {settings.savedMessage}
          </Flash>
        )}
        {settings.saveError && (
          <Flash variant="danger" style={{ marginBottom: "8px" }}>
            {settings.saveError}
          </Flash>
        )}

        {settings.activeSection === "general" && (
          <GeneralSettingsSection
            space={space}
            canAdmin={viewerState.canAdmin}
            saving={settings.saving}
            onSaveSpacePatch={settings.handleSaveSpacePatch}
            {...settings.general}
          />
        )}

        {settings.activeSection === "access" && (
          <MembersSettingsSection
            canAdmin={viewerState.canAdmin}
            totalMembers={members.length}
            memberFilter={settings.access.memberFilter}
            setMemberFilter={settings.access.setMemberFilter}
            newMemberUsername={settings.access.newMemberUsername}
            setNewMemberUsername={settings.access.setNewMemberUsername}
            newMemberRole={settings.access.newMemberRole}
            setNewMemberRole={settings.access.setNewMemberRole}
            addingMember={settings.access.addingMember}
            filteredMembers={settings.access.filteredMembers}
            onAddMember={settings.access.handleAddMember}
            onRemoveMember={settings.access.handleRemoveMember}
            onChangeRole={settings.access.handleChangeRole}
          />
        )}

        {settings.activeSection === "git" && (
          <GitVaultSettingsSection
            space={space}
            preset={preset}
            canAdmin={viewerState.canAdmin}
            saving={settings.saving}
            defaultBranch={settings.git.defaultBranch}
            setDefaultBranch={settings.git.setDefaultBranch}
            requireEcoSignoff={settings.git.requireEcoSignoff}
            setRequireEcoSignoff={settings.git.setRequireEcoSignoff}
            requireSimCheck={settings.git.requireSimCheck}
            setRequireSimCheck={settings.git.setRequireSimCheck}
            requireSignedCommits={settings.git.requireSignedCommits}
            setRequireSignedCommits={settings.git.setRequireSignedCommits}
            cadDiffing={settings.git.cadDiffing}
            setCadDiffing={settings.git.setCadDiffing}
            daeDiffing={settings.git.daeDiffing}
            setDaeDiffing={settings.git.setDaeDiffing}
            autoIndexOnPush={settings.git.autoIndexOnPush}
            setAutoIndexOnPush={settings.git.setAutoIndexOnPush}
            allowPublicIssues={settings.git.allowPublicIssues}
            setAllowPublicIssues={settings.git.setAllowPublicIssues}
            copiedCloneUrl={settings.git.copiedCloneUrl}
            gitCloneUrl={settings.git.gitCloneUrl}
            onCopyCloneUrl={settings.git.handleCopyCloneUrl}
            onSaveSpacePatch={settings.handleSaveSpacePatch}
            onSaveGitVault={settings.git.handleSaveGitVault}
          />
        )}

        {settings.activeSection === "plm" && (
          <PlmGovernanceSettingsSection
            canAdmin={viewerState.canAdmin}
            saving={settings.saving}
            minApprovers={settings.plm.minApprovers}
            setMinApprovers={settings.plm.setMinApprovers}
            requireEd25519={settings.plm.requireEd25519}
            setRequireEd25519={settings.plm.setRequireEd25519}
            enforceSimulationTolerance={settings.plm.enforceSimulationTolerance}
            setEnforceSimulationTolerance={settings.plm.setEnforceSimulationTolerance}
            immutableGitNotesAudit={settings.plm.immutableGitNotesAudit}
            setImmutableGitNotesAudit={settings.plm.setImmutableGitNotesAudit}
            emergencyBypassAllowed={settings.plm.emergencyBypassAllowed}
            setEmergencyBypassAllowed={settings.plm.setEmergencyBypassAllowed}
            onSavePolicy={settings.plm.handleSavePlmGovernance}
          />
        )}

        {settings.activeSection === "features" && (
          <ModulesSettingsSection
            canAdmin={viewerState.canAdmin}
            saving={settings.saving}
            enableAi={settings.modules.enableAi}
            setEnableAi={settings.modules.setEnableAi}
            enableCanvas={settings.modules.enableCanvas}
            setEnableCanvas={settings.modules.setEnableCanvas}
            enableCode={settings.modules.enableCode}
            setEnableCode={settings.modules.setEnableCode}
            enableIssues={settings.modules.enableIssues}
            setEnableIssues={settings.modules.setEnableIssues}
            enableChanges={settings.modules.enableChanges}
            setEnableChanges={settings.modules.setEnableChanges}
            enableChat={settings.modules.enableChat}
            setEnableChat={settings.modules.setEnableChat}
            enableDocs={settings.modules.enableDocs}
            setEnableDocs={settings.modules.setEnableDocs}
            enableRepos={settings.modules.enableRepos}
            setEnableRepos={settings.modules.setEnableRepos}
            landingTab={settings.modules.landingTab}
            setLandingTab={settings.modules.setLandingTab}
            onSaveModules={settings.modules.handleSaveModules}
          />
        )}

        {settings.activeSection === "integrations" && (
          <IntegrationsSettingsSection
            canAdmin={viewerState.canAdmin}
            savedJira={settings.integrations.savedJira}
            jiraBaseUrl={settings.integrations.jiraBaseUrl}
            setJiraBaseUrl={settings.integrations.setJiraBaseUrl}
            jiraEmail={settings.integrations.jiraEmail}
            setJiraEmail={settings.integrations.setJiraEmail}
            jiraApiToken={settings.integrations.jiraApiToken}
            setJiraApiToken={settings.integrations.setJiraApiToken}
            jiraJql={settings.integrations.jiraJql}
            setJiraJql={settings.integrations.setJiraJql}
            jiraModelField={settings.integrations.jiraModelField}
            setJiraModelField={settings.integrations.setJiraModelField}
            jiraAutoComment={settings.integrations.jiraAutoComment}
            setJiraAutoComment={settings.integrations.setJiraAutoComment}
            testingJira={settings.integrations.testingJira}
            savingJira={settings.integrations.savingJira}
            onSaveJiraIntegration={settings.integrations.handleSaveJiraIntegration}
          />
        )}

        {settings.activeSection === "danger" && (
          <DangerZoneSettingsSection
            space={space}
            canAdmin={viewerState.canAdmin}
            myOrgs={myOrgs}
            currentUsername={settings.user ? settings.user.username : null}
            visibility={settings.danger.visibility}
            showVisibilityModal={settings.danger.showVisibilityModal}
            setShowVisibilityModal={settings.danger.setShowVisibilityModal}
            selectedNewVisibility={settings.danger.selectedNewVisibility}
            setSelectedNewVisibility={settings.danger.setSelectedNewVisibility}
            transferTargetType={settings.danger.transferTargetType}
            setTransferTargetType={settings.danger.setTransferTargetType}
            transferTargetSlug={settings.danger.transferTargetSlug}
            setTransferTargetSlug={settings.danger.setTransferTargetSlug}
            showTransferModal={settings.danger.showTransferModal}
            setShowTransferModal={settings.danger.setShowTransferModal}
            showDeleteModal={settings.danger.showDeleteModal}
            setShowDeleteModal={settings.danger.setShowDeleteModal}
            deleteConfirmSlug={settings.danger.deleteConfirmSlug}
            setDeleteConfirmSlug={settings.danger.setDeleteConfirmSlug}
            onConfirmVisibilityChange={settings.danger.handleConfirmVisibilityChange}
            onConfirmTransfer={settings.danger.handleConfirmTransfer}
            onConfirmDelete={settings.danger.handleConfirmDelete}
          />
        )}
      </Box>

      {settings.access.pendingRemoveMember && (
        <Dialog onClose={settings.access.cancelRemoveMember} title="Remove Space Member">
          <Box p={3} display="flex" flexDirection="column" gap={3}>
            <Text style={{ fontSize: "13.5px" }}>
              Are you sure you want to remove <strong>@{settings.access.pendingRemoveMember.username}</strong> from{" "}
              <strong>{space.name}</strong>?
            </Text>
            <Box display="flex" justifyContent="flex-end" gap={2} mt={2}>
              <Button disabled={settings.access.removingMember} onClick={settings.access.cancelRemoveMember}>
                Cancel
              </Button>
              <Button
                variant="danger"
                disabled={settings.access.removingMember}
                onClick={() => void settings.access.confirmRemoveMember()}
              >
                {settings.access.removingMember ? "Removing..." : "Remove Member"}
              </Button>
            </Box>
          </Box>
        </Dialog>
      )}
    </SettingsLayout>
  );
};

export default SpaceSettingsTab;
