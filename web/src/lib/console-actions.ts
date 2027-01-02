/**
 * Typed action catalog and fuzzy matcher backing the global Command Palette (`⌘/Ctrl+K`).
 */

export interface ConsolePaletteAction {
  id: string;
  group: "navigation" | "conversation" | "inspector" | "settings" | "desk" | "thread";
  title: string;
  subtitle?: string;
  keywords?: string;
  shortcut?: string;
  disabledReason?: string;
  run: () => void;
}

const GROUP_LABELS: Record<ConsolePaletteAction["group"], string> = {
  conversation: "对话操作",
  navigation: "视图跳转",
  inspector: "检视面板",
  settings: "偏好与设置",
  desk: "切换工位",
  thread: "最近对话",
};

export function actionGroupLabel(group: ConsolePaletteAction["group"]): string {
  return GROUP_LABELS[group];
}

export function filterPaletteActions(actions: readonly ConsolePaletteAction[], query: string): ConsolePaletteAction[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...actions];
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: Array<{ action: ConsolePaletteAction; score: number }> = [];
  for (const action of actions) {
    const title = action.title.toLowerCase();
    const sub = (action.subtitle ?? "").toLowerCase();
    const kw = (action.keywords ?? "").toLowerCase();
    const grp = GROUP_LABELS[action.group].toLowerCase();
    let totalScore = 0;
    let matchedAll = true;
    for (const token of tokens) {
      let tokenScore = -1;
      if (title === token) tokenScore = 100;
      else if (title.startsWith(token)) tokenScore = 80;
      else if (title.includes(token)) tokenScore = 60;
      else if (sub.includes(token)) tokenScore = 40;
      else if (kw.includes(token)) tokenScore = 25;
      else if (grp.includes(token)) tokenScore = 15;
      if (tokenScore < 0) {
        matchedAll = false;
        break;
      }
      totalScore += tokenScore;
    }
    if (matchedAll) {
      if (title === q) totalScore += 50;
      else if (title.startsWith(q)) totalScore += 25;
      scored.push({ action, score: totalScore });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.action);
}

export function buildConsolePaletteActions(input: {
  activeConvId: string | null;
  busy: boolean;
  rightOpen: boolean;
  theme: "light" | "dark" | "system";
  selectedDeskFilter?: string | null;
  desks: Array<{ name: string; cwd: string; archived: boolean }>;
  conversations: Array<{ id: string; title: string; desk: string }>;
  onCreateConversation: () => void;
  onCompact: () => void;
  onReload: () => void;
  onNavigateView: (view: "chat" | "tasks" | "runs" | "memory" | "events" | "skills-mcp") => void;
  onOpenDockTab: (tabId: "files" | "changes") => void;
  onToggleRight: () => void;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
  onSelectDesk: (desk: string) => void;
  onClearDeskFilter?: () => void;
  onSelectConversation: (id: string) => void;
}): ConsolePaletteAction[] {
  const items: ConsolePaletteAction[] = [
    { id: "conv.new", group: "conversation", title: "新建对话", shortcut: "⌘N", run: input.onCreateConversation },
    {
      id: "conv.compact",
      group: "conversation",
      title: "压缩当前对话上下文",
      disabledReason: !input.activeConvId ? "当前没有打开的对话" : input.busy ? "回合运行中，请稍候" : undefined,
      run: input.onCompact,
    },
    {
      id: "conv.reload",
      group: "conversation",
      title: "热重载技能与配置",
      disabledReason: !input.activeConvId ? "当前没有打开的对话" : input.busy ? "回合运行中，请稍候" : undefined,
      run: input.onReload,
    },
    {
      id: "nav.chat",
      group: "navigation",
      title: "切换到对话",
      shortcut: "⌘1",
      run: () => input.onNavigateView("chat"),
    },
    {
      id: "nav.tasks",
      group: "navigation",
      title: "切换到任务",
      shortcut: "⌘2",
      run: () => input.onNavigateView("tasks"),
    },
    {
      id: "nav.runs",
      group: "navigation",
      title: "切换到委派与作业",
      shortcut: "⌘3",
      run: () => input.onNavigateView("runs"),
    },
    {
      id: "nav.memory",
      group: "navigation",
      title: "切换到记忆与日记",
      shortcut: "⌘4",
      run: () => input.onNavigateView("memory"),
    },
    {
      id: "nav.events",
      group: "navigation",
      title: "切换到事件与触发器",
      shortcut: "⌘5",
      run: () => input.onNavigateView("events"),
    },
    {
      id: "nav.skills",
      group: "navigation",
      title: "切换到技能、角色与 MCP",
      keywords: "skills mcp subagents 角色 子代理",
      shortcut: "⌘6",
      run: () => input.onNavigateView("skills-mcp"),
    },
    { id: "dock.files", group: "inspector", title: "打开工作区文件树", run: () => input.onOpenDockTab("files") },
    { id: "dock.changes", group: "inspector", title: "打开工作区 Git 变更", run: () => input.onOpenDockTab("changes") },
    {
      id: "dock.toggle",
      group: "inspector",
      title: input.rightOpen ? "收起右侧检视面板" : "展开右侧检视面板",
      shortcut: "⌘.",
      run: input.onToggleRight,
    },
    { id: "settings.open", group: "settings", title: "打开设置中心", shortcut: "⌘,", run: input.onOpenSettings },
    {
      id: "theme.toggle",
      group: "settings",
      title: input.theme === "dark" ? "切换到浅色主题" : "切换到深色主题",
      run: input.onToggleTheme,
    },
  ];
  if (input.selectedDeskFilter && input.onClearDeskFilter) {
    items.push({
      id: "desk:__all__",
      group: "desk",
      title: "切换到全部工位",
      subtitle: `当前筛选：${input.selectedDeskFilter}`,
      keywords: "all desks 全部",
      run: input.onClearDeskFilter,
    });
  }
  for (const d of input.desks.filter((item) => !item.archived)) {
    items.push({
      id: `desk:${d.name}`,
      group: "desk",
      title: `工位：${d.name}`,
      subtitle: d.cwd,
      run: () => input.onSelectDesk(d.name),
    });
  }
  for (const c of input.conversations.slice(0, 12)) {
    items.push({
      id: `conv:${c.id}`,
      group: "thread",
      title: c.title,
      subtitle: c.desk,
      run: () => input.onSelectConversation(c.id),
    });
  }
  return items;
}
