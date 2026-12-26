import { lazy, Suspense } from "react";
import { toast } from "sonner";
import { CreateDeskDialog, DeskCwdDialog } from "@/components/desk/DeskDialogs";
import { api } from "@/lib/api-client";
import type { ThemePreference } from "@/lib/theme";
import type { DeskSummary, ModelsCatalog, RuntimeSnapshot } from "@/lib/types";
import type { Location as SettingsLocation, Section as SettingsSection } from "@/views/settings/fields";

const LazySettingsDialog = lazy(() =>
  import("@/views/settings/SettingsDialog").then((m) => ({ default: m.SettingsDialog })),
);

export function ConsoleDialogs({
  createDeskOpen,
  setCreateDeskOpen,
  editCwdDesk,
  setEditCwdDesk,
  activeConvId,
  refreshDesks,
  refreshRuntime,
  setSelectedDeskFilter,
  settings,
  openSettings,
  fullAccess,
  version,
  theme,
  setTheme,
  modelsCatalog,
  isTurnBusy,
  refreshModels,
  onMcpMutated,
  runtime,
}: {
  createDeskOpen: boolean;
  setCreateDeskOpen: (open: boolean) => void;
  editCwdDesk: DeskSummary | null;
  setEditCwdDesk: (desk: DeskSummary | null) => void;
  activeConvId: string | null;
  refreshDesks: () => Promise<void>;
  refreshRuntime: (convId: string) => Promise<void>;
  setSelectedDeskFilter: (desk: string | null) => void;
  settings: SettingsLocation | null;
  openSettings: (loc: SettingsLocation | null) => void;
  fullAccess: boolean;
  version: string;
  theme: ThemePreference;
  setTheme: (theme: ThemePreference) => void;
  modelsCatalog: ModelsCatalog | null;
  isTurnBusy: boolean;
  refreshModels: () => Promise<void>;
  onMcpMutated: () => void;
  runtime: RuntimeSnapshot | null;
}) {
  return (
    <>
      <CreateDeskDialog
        open={createDeskOpen}
        onOpenChange={setCreateDeskOpen}
        onCreate={async (name, cwd) => {
          await api.createDesk(name, cwd);
          await refreshDesks();
          setSelectedDeskFilter(name.toLowerCase());
          toast.success(`已创建工位「${name}」`);
        }}
      />

      <DeskCwdDialog
        desk={editCwdDesk}
        onOpenChange={(open) => {
          if (!open) setEditCwdDesk(null);
        }}
        onSave={async (deskName, cwd) => {
          await api.setDeskCwd(deskName, cwd);
          await refreshDesks();
          if (activeConvId) await refreshRuntime(activeConvId);
          toast.success(cwd ? `已更新工位「${deskName}」工作目录` : `已恢复工位「${deskName}」默认目录`);
        }}
      />

      {settings && (
        <Suspense fallback={null}>
          <LazySettingsDialog
            initial={settings}
            full={fullAccess}
            version={version}
            close={() => openSettings(null)}
            theme={theme}
            setTheme={setTheme}
            models={modelsCatalog}
            busy={isTurnBusy}
            refreshModels={refreshModels}
            refresh={async (section: SettingsSection) => {
              if (section === "mcp") onMcpMutated();
              if (section === "providers" || section === "model") {
                await refreshModels();
                if (activeConvId) await refreshRuntime(activeConvId);
              }
            }}
            reload={
              activeConvId && runtime?.activeRunner
                ? async () => {
                    const res = await api.reloadSession(activeConvId);
                    await refreshRuntime(activeConvId);
                    if (res.warnings.length) toast.warning(`重载有 ${res.warnings.length} 条提醒`);
                  }
                : undefined
            }
          />
        </Suspense>
      )}
    </>
  );
}
