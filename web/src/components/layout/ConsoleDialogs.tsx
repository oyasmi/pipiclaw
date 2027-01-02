import { lazy, Suspense } from "react";
import { toast } from "sonner";
import { CreateDeskDialog, DeskCwdDialog } from "@/components/desk/DeskDialogs";
import { api } from "@/lib/api-client";
import type { ThemePreference } from "@/lib/theme";
import type { DeskSummary, ModelsCatalog } from "@/lib/types";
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
  onDeskCreated,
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
}: {
  createDeskOpen: boolean;
  setCreateDeskOpen: (open: boolean) => void;
  editCwdDesk: DeskSummary | null;
  setEditCwdDesk: (desk: DeskSummary | null) => void;
  activeConvId: string | null;
  refreshDesks: () => Promise<void>;
  refreshRuntime: (convId: string) => Promise<void>;
  onDeskCreated: (deskName: string) => Promise<void>;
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
}) {
  return (
    <>
      <CreateDeskDialog
        open={createDeskOpen}
        onOpenChange={setCreateDeskOpen}
        onCreate={async (name, cwd) => {
          const created = await api.createDesk(name, cwd);
          await onDeskCreated(created.desk);
          toast.success(`已创建并切换到工位「${created.desk}」`);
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
            reload={async () => {
              const res = await api.reloadAllSessions();
              if (activeConvId) await refreshRuntime(activeConvId);
              if (res.warnings.length > 0) {
                toast.warning(
                  `已重载 ${res.reloaded} 个会话${res.deferred > 0 ? `，另有 ${res.deferred} 个忙时会话将在空闲后生效` : ""}（${res.warnings.length} 条提醒）`,
                );
              } else {
                toast.success(
                  res.deferred > 0
                    ? `已重载 ${res.reloaded} 个会话，另有 ${res.deferred} 个运行中会话将在空闲后生效`
                    : `已重载全部活跃会话（${res.reloaded} 个）`,
                );
              }
            }}
          />
        </Suspense>
      )}
    </>
  );
}
