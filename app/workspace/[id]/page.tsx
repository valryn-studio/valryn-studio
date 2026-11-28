"use client";

import { useParams } from "next/navigation";
import { WorkspaceLayout } from "@/components/workspace/WorkspaceLayout";
import { useT } from "@/src/i18n";

export default function WorkspacePage() {
  const t = useT();
  const params = useParams();
  const projectId = params?.id as string | undefined;

  if (!projectId) {
    return (
      <div className="min-h-screen bg-bg text-ink flex items-center justify-center text-xs">
        {t("workspace.noProjectId")}
      </div>
    );
  }

  return <WorkspaceLayout projectId={projectId} />;
}
