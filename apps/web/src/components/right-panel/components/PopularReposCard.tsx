// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { Text } from "@primer/react";
import React from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type { SocialRepoRecord } from "../../../api/social";
import { RepoAvatarBadge } from "../../../pages/RepositoryListPage";
import { Card, CardHeader, CardTitle, PanelList, ShowMoreLink, TrendingItem } from "../styles";

export interface PopularReposCardProps {
  popularRepos: SocialRepoRecord[];
}

export const PopularReposCard: React.FC<PopularReposCardProps> = ({ popularRepos }) => {
  const navigate = useNavigate();
  const location = useLocation();
  const isRepos = location.pathname.replace(/\/$/, "") === "/repos";

  if (popularRepos.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Popular Repositories</CardTitle>
      </CardHeader>
      <PanelList>
        {popularRepos.map((repo) => {
          const provider = repo.provider || "github";
          const namespace = repo.namespace ?? "";
          const project = repo.project || repo.name;
          const targetUrl = `/repos/${provider}/${namespace}/${project}`;
          const isActive = location.pathname === targetUrl || location.pathname.startsWith(`${targetUrl}/`);

          return (
            <TrendingItem
              key={repo.id || `${provider}:${namespace}/${project}`}
              $active={isActive}
              onClick={() => navigate(targetUrl)}
            >
              <Link
                to={targetUrl}
                onClick={(e) => e.stopPropagation()}
                style={{
                  flex: 1,
                  minWidth: 0,
                  textDecoration: "none",
                  color: "inherit",
                  display: "flex",
                  alignItems: "center",
                  gap: "10px",
                  overflow: "hidden",
                }}
              >
                <RepoAvatarBadge
                  url={repo.avatar_url ?? undefined}
                  name={project}
                  namespace={namespace}
                  provider={provider}
                  description={repo.description ?? null}
                  size={34}
                />
                <Box flex={1} minWidth={0} display="flex" flexDirection="column">
                  <Text
                    style={{
                      fontWeight: 600,
                      fontSize: "13px",
                      lineHeight: "18px",
                      color: "var(--color-text-heading)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={`${repo.namespace}/${repo.project}`}
                  >
                    {repo.project}
                  </Text>
                  <Text
                    style={{
                      color: "var(--color-text-muted)",
                      fontSize: "12px",
                      lineHeight: "16px",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={repo.namespace}
                  >
                    {repo.namespace}
                  </Text>
                </Box>
              </Link>
            </TrendingItem>
          );
        })}
        {!isRepos && <ShowMoreLink to="/repos">Explore all repositories →</ShowMoreLink>}
      </PanelList>
    </Card>
  );
};
