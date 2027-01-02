import { toast } from "sonner";
import { Composer, type PendingAttachment } from "@/components/chat/Composer";
import { MessageTimeline } from "@/components/chat/MessageTimeline";
import { ModelSelector } from "@/components/chat/ModelSelector";
import { QueuedResponsesStrip } from "@/components/chat/QueuedResponsesStrip";
import { TopBar } from "@/components/layout/TopBar";
import { api } from "@/lib/api-client";
import { type ChatStreamStore, useConversationStream } from "@/lib/chat-stream-store";
import { formatApiErrorZh } from "@/lib/labels";
import type {
  CommandsCatalog,
  ConversationSummary,
  DeskSummary,
  ModelsCatalog,
  RuntimeSnapshot,
  WireConversationItem,
} from "@/lib/types";
import type { WsConnectionState } from "@/lib/ws-client";
import type { Location as SettingsLocation } from "@/views/settings/fields";

export function buildOpenAiInput(text: string, attachments: PendingAttachment[]): unknown {
  if (attachments.length === 0) return text;
  const content: Array<Record<string, unknown>> = [];
  if (text.trim()) {
    content.push({ type: "input_text", text });
  }
  for (const att of attachments) {
    if (att.kind === "image") {
      content.push({ type: "input_image", image_url: att.dataUrl });
    } else {
      content.push({ type: "input_file", filename: att.file.name, file_data: att.dataUrl });
    }
  }
  return [{ type: "message", role: "user", content }];
}

export function makeOptimisticUserItem(text: string, attachments: PendingAttachment[]): WireConversationItem {
  const content: WireConversationItem["content"] = [];
  if (text.trim()) content.push({ type: "input_text", text });
  for (const att of attachments) {
    if (att.kind === "image") content.push({ type: "input_image", image_url: att.dataUrl });
    else content.push({ type: "input_file", filename: att.file.name });
  }
  return {
    id: `opt_user_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type: "message",
    role: "user",
    status: "completed",
    content,
    pipiclaw_created_at: Math.floor(Date.now() / 1000),
  };
}

export function ConsoleChatPane({
  visible,
  leftOpen,
  onToggleLeft,
  rightOpen,
  onToggleRight,
  onOpenContextInspector,
  activeConversation,
  activeConvId,
  desks,
  runtime,
  wsState,
  chatDesk,
  chatStreamStore,
  itemsLoading,
  hasOlderItems,
  loadingOlderItems,
  onLoadOlder,
  onPreviewDocument,
  onForkConversation,
  onRewindConversation,
  fullAccess,
  modelsCatalog,
  setModelsCatalog,
  openSettings,
  isTurnBusy,
  commands,
  composerPrefill,
  pendingChip,
  onSend,
  onStop,
  onCancelQueued,
  refreshConversations,
  refreshRuntime,
  refreshDesks,
  setRuntime,
  isStillActiveConv,
}: {
  visible: boolean;
  leftOpen: boolean;
  onToggleLeft: () => void;
  rightOpen: boolean;
  onToggleRight: () => void;
  onOpenContextInspector: () => void;
  activeConversation: ConversationSummary | null;
  activeConvId: string | null;
  desks: DeskSummary[];
  runtime: RuntimeSnapshot | null;
  wsState: WsConnectionState;
  chatDesk: string;
  chatStreamStore: ChatStreamStore;
  itemsLoading: boolean;
  hasOlderItems: boolean;
  loadingOlderItems: boolean;
  onLoadOlder: () => void;
  onPreviewDocument: (scope: "cwd" | "desk", path: string) => void;
  onForkConversation: (responseId: string) => Promise<void>;
  onRewindConversation: (responseId: string) => Promise<void>;
  fullAccess: boolean;
  modelsCatalog: ModelsCatalog | null;
  setModelsCatalog: (next: ModelsCatalog | null) => void;
  openSettings: (loc: SettingsLocation) => void;
  isTurnBusy: boolean;
  commands: CommandsCatalog | null;
  composerPrefill: { id: number; text: string } | null;
  pendingChip?: { id: number; path: string } | null;
  onSend: (payload: {
    text: string;
    attachments: PendingAttachment[];
    mode: "normal" | "steer" | "followup";
  }) => Promise<void>;
  onStop: () => void;
  onCancelQueued?: (responseId: string) => void;
  refreshConversations: () => Promise<ConversationSummary[] | undefined>;
  refreshRuntime: (convId: string) => Promise<void>;
  refreshDesks: () => Promise<void>;
  setRuntime: (next: RuntimeSnapshot | null) => void;
  isStillActiveConv: (convId: string) => boolean;
}) {
  const chatStream = useConversationStream(chatStreamStore, activeConvId);
  const effectiveTurnBusy = isTurnBusy || chatStream.streaming;

  return (
    <div
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => e.preventDefault()}
      className={visible ? "@container/chat flex h-full min-h-0 flex-col" : "hidden"}
    >
      <TopBar
        leftOpen={leftOpen}
        onToggleLeft={onToggleLeft}
        rightOpen={rightOpen}
        onToggleRight={onToggleRight}
        onOpenContextInspector={onOpenContextInspector}
        conversation={activeConversation}
        desks={desks}
        runtime={runtime}
        wsState={wsState}
        onRenameConversation={async (title) => {
          if (!activeConvId) return;
          await api.patchConversation(activeConvId, { title });
          await refreshConversations();
        }}
        onBindDesk={async (desk) => {
          if (!activeConvId) return;
          try {
            await api.bindConversationDesk(activeConvId, desk);
            await Promise.all([refreshConversations(), refreshRuntime(activeConvId), refreshDesks()]);
            toast.success(`已切换工位至「${desk}」`);
          } catch (err) {
            toast.error(formatApiErrorZh(err, "切换工位失败"));
          }
        }}
        onNewSession={async () => {
          if (!activeConvId) return;
          try {
            const res = await api.startNewSession(activeConvId);
            await refreshRuntime(activeConvId);
            toast.success(`已开启新会话（${res.sessionId.slice(0, 8)}）`);
          } catch (err) {
            toast.error(formatApiErrorZh(err, "开启新会话失败"));
          }
        }}
        onCompact={async () => {
          if (!activeConvId) return;
          try {
            const res = await api.compactSession(activeConvId);
            await refreshRuntime(activeConvId);
            toast.success(
              res.tokensBefore !== undefined
                ? `已压缩上下文（${res.tokensBefore} → ${res.estimatedTokensAfter ?? "?"} tokens）`
                : "已压缩当前会话上下文",
            );
          } catch (err) {
            toast.error(formatApiErrorZh(err, "压缩上下文失败"));
          }
        }}
        onReload={async () => {
          if (!activeConvId) return;
          try {
            const res = await api.reloadSession(activeConvId);
            await Promise.all([
              refreshRuntime(activeConvId),
              api
                .listModels()
                .then(setModelsCatalog)
                .catch(() => undefined),
            ]);
            toast.success(res.warnings.length > 0 ? `重载完成（${res.warnings.length} 条提醒）` : "已热重载技能与配置");
          } catch (err) {
            toast.error(formatApiErrorZh(err, "热重载失败"));
          }
        }}
      />

      {fullAccess && modelsCatalog?.models.length === 0 && (
        <div className="flex flex-wrap justify-center gap-2 bg-muted px-3 py-2 text-ui text-muted-foreground">
          暂无可用模型。
          <button
            type="button"
            className="cursor-pointer font-medium text-foreground underline underline-offset-4"
            onClick={() => openSettings({ section: "providers", adding: "choose" })}
          >
            添加模型供应商
          </button>
        </div>
      )}
      <MessageTimeline
        key={activeConvId ?? "none"}
        desk={chatDesk}
        conversationId={activeConvId}
        items={chatStream.items}
        loading={itemsLoading}
        streaming={chatStream.streaming}
        busy={effectiveTurnBusy}
        isCompacting={Boolean(runtime?.isCompacting)}
        hasOlder={hasOlderItems}
        loadingOlder={loadingOlderItems}
        onLoadOlder={onLoadOlder}
        onPreviewDocument={onPreviewDocument}
        onFork={onForkConversation}
        onRewind={onRewindConversation}
      />

      <QueuedResponsesStrip
        items={runtime?.queuedResponses ?? []}
        onCancel={(responseId) => onCancelQueued?.(responseId)}
      />

      <Composer
        conversationId={activeConvId}
        desk={chatDesk}
        busy={effectiveTurnBusy}
        welcomeDesk={!itemsLoading && !effectiveTurnBusy && !chatStream.items.length ? chatDesk : undefined}
        onQuickPrompt={(prompt) => void onSend({ text: prompt, attachments: [], mode: "normal" })}
        modelSelector={
          activeConversation &&
          runtime && (
            <ModelSelector
              canSetDefault={fullAccess}
              runtime={runtime}
              modelsCatalog={modelsCatalog}
              isBusy={effectiveTurnBusy || activeConversation.turnPhase !== "idle"}
              onUpdateRuntime={async (patch) => {
                try {
                  const next = await api.updateRuntime(activeConversation.id, patch);
                  if (isStillActiveConv(activeConversation.id)) setRuntime(next);
                  if (patch.setDefault)
                    void api
                      .listModels()
                      .then(setModelsCatalog)
                      .catch(() => undefined);
                  toast.success(patch.setDefault ? "已更新并保存为全局默认" : "已切换当前会话配置");
                } catch (err) {
                  toast.error(formatApiErrorZh(err, "更新运行配置失败"));
                }
              }}
            />
          )
        }
        commands={commands}
        prefill={composerPrefill}
        pendingChip={pendingChip}
        onSend={onSend}
        onStop={onStop}
      />
    </div>
  );
}
