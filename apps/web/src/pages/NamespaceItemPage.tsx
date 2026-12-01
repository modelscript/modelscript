// SPDX-License-Identifier: AGPL-3.0-or-later

import Spinner from "@modelscript/editor/internal/Spinner";
import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { getSpaceDetail } from "../api";
import NotFoundPage from "./NotFoundPage";
import PackageDetailPage from "./PackageDetailPage";
import SpacePage from "./SpacePage";

type ResolvedKind = "loading" | "space" | "package" | "not_found";

/**
 * Unified root-level resolver for `/@namespace/@name` and `/@namespace/name`.
 * Both Spaces and Scoped Packages share the same root URL namespace:
 * - If a Space exists at `@namespace/name`, renders `<SpacePage />`.
 * - Otherwise, if a Package exists at `@namespace/name`, renders `<PackageDetailPage />`.
 * - Otherwise, renders `<NotFoundPage />`.
 */
export default function NamespaceItemPage() {
  const { namespace, spaceSlug } = useParams<{ namespace?: string; spaceSlug?: string }>();
  const cleanNs = (namespace || "").replace(/^@+/, "");
  const cleanSlug = (spaceSlug || "").replace(/^@+/, "");
  const [kind, setKind] = useState<ResolvedKind>("loading");

  useEffect(() => {
    let cancelled = false;
    if (!cleanNs || !cleanSlug) {
      setKind("not_found");
      return;
    }

    setKind("loading");

    const checkSpace = getSpaceDetail(cleanNs, cleanSlug)
      .then(() => true)
      .catch(() => false);

    const checkPackage = fetch(
      `/api/v1/libraries/${encodeURIComponent(`@${cleanNs}`)}/${encodeURIComponent(cleanSlug)}`,
      { credentials: "include" },
    )
      .then((res) => res.ok)
      .catch(() => false);

    Promise.all([checkSpace, checkPackage]).then(([isSpace, isPackage]) => {
      if (cancelled) return;
      if (isSpace) {
        setKind("space");
      } else if (isPackage) {
        setKind("package");
      } else {
        setKind("not_found");
      }
    });

    return () => {
      cancelled = true;
    };
  }, [cleanNs, cleanSlug]);

  if (kind === "loading") {
    return (
      <div style={{ display: "flex", justifyContent: "center", alignItems: "center", minHeight: "40vh" }}>
        <Spinner size="medium" />
      </div>
    );
  }

  if (kind === "space") {
    return <SpacePage />;
  }

  if (kind === "package") {
    return <PackageDetailPage />;
  }

  return <NotFoundPage />;
}
