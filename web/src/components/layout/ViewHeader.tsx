import { PanelLeft, PanelRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { WsConnectionState } from "@/lib/ws-client";

interface ViewHeaderProps {
  title: string;
  desk?: string;
  wsState?: WsConnectionState;
  leftOpen?: boolean;
  onToggleLeft?: () => void;
  rightOpen?: boolean;
  onToggleRight?: () => void;
  status?: React.ReactNode;
  children: React.ReactNode;
}

export function ViewHeader({
  title,
  desk,
  wsState,
  leftOpen,
  onToggleLeft,
  rightOpen,
  onToggleRight,
  status,
  children,
}: ViewHeaderProps) {
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b px-3 text-muted-foreground @[650px]:px-6">
      {!leftOpen && onToggleLeft && (
        <Button
          variant="ghost"
          size="icon"
          onClick={onToggleLeft}
          aria-label="展开侧边栏"
          title="展开侧边栏（Ctrl/⌘+B）"
        >
          <PanelLeft className="size-[18px]" />
        </Button>
      )}
      {desk && (
        <div className="hidden min-w-0 max-w-1/4 items-center gap-3 text-ui @[380px]:flex">
          <span className="truncate" title={desk}>
            {desk}
          </span>
          <span aria-hidden="true" className="text-input">
            /
          </span>
        </div>
      )}
      <h1 className="truncate text-reading font-medium text-foreground">{title}</h1>
      <div className="hidden @[520px]:flex">{status}</div>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {wsState && wsState !== "open" && (
          <Badge variant="warning" title="实时通道重连中">
            {wsState === "reconnecting" ? "重连中…" : "连接中…"}
          </Badge>
        )}
        {children}
        {onToggleRight && (
          <Button
            variant="ghost"
            size="icon"
            onClick={onToggleRight}
            aria-label={rightOpen ? "收起检视面板" : "展开检视面板"}
            title={rightOpen ? "收起检视面板" : "展开检视面板"}
          >
            <PanelRight className="size-[18px]" />
          </Button>
        )}
      </div>
    </header>
  );
}
