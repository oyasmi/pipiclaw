import { Check, Copy, Eye, EyeOff, KeyRound, Monitor, Moon, Sun } from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { BrandMark } from "@/components/ui/brand-mark";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ApiError } from "@/lib/api-client";
import type { ThemePreference } from "@/lib/theme";

interface LoginUnlockViewProps {
  version: string;
  theme: ThemePreference;
  onThemeChange: (next: ThemePreference) => void;
  onLogin: (key: string) => Promise<void>;
}

const KEY_ADD_CMD = "pipiclaw webapi key add web";

export function LoginUnlockView({ version, theme, onThemeChange, onLogin }: LoginUnlockViewProps) {
  const [keyInput, setKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const cycleTheme = () => {
    if (theme === "system") {
      const currentlyDark = document.documentElement.classList.contains("dark");
      onThemeChange(currentlyDark ? "light" : "dark");
      return;
    }
    onThemeChange(theme === "dark" ? "light" : "dark");
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = keyInput.trim();
    if (!trimmed) {
      setError("请输入 Web API 访问密钥（pk_…）。");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await onLogin(trimmed);
      setKeyInput("");
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setError("尝试过于频繁，请稍候 1 分钟再试。");
      } else if (err instanceof ApiError && err.status === 401) {
        setError("密钥无效或已被移除，请核对后重试。");
      } else {
        setError(err instanceof Error ? err.message : "解锁失败，请确认服务正在运行。");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(KEY_ADD_CMD);
      setCopied(true);
      toast.success("已复制密钥签发命令");
      setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("无法访问剪贴板");
    }
  };

  const themeLabel =
    theme === "dark"
      ? "外观：深色（点击切换浅色）"
      : theme === "light"
        ? "外观：浅色（点击切换深色）"
        : "外观：跟随系统（点击切换）";

  return (
    <div className="relative flex h-full w-full flex-col overflow-auto items-center bg-background px-5 py-16">
      <div className="absolute right-5 top-5">
        <Button variant="ghost" size="icon" onClick={cycleTheme} aria-label={themeLabel} title={themeLabel}>
          {theme === "dark" ? (
            <Moon className="h-4 w-4" />
          ) : theme === "light" ? (
            <Sun className="h-4 w-4" />
          ) : (
            <Monitor className="h-4 w-4" />
          )}
        </Button>
      </div>

      <div className="my-auto w-full max-w-[360px]">
        <div className="mb-5 flex items-center gap-3">
          <BrandMark />
          <div>
            <h1 className="text-xl font-medium tracking-tight text-foreground">Pipiclaw Web 工作台</h1>
            <p className="text-xs text-muted-foreground">
              输入访问密钥以继续{version && version !== "0.0.0" ? ` · v${version}` : ""}
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div className="space-y-1.5">
            <label htmlFor="pipiclaw-key" className="block text-xs font-medium text-muted-foreground">
              访问密钥（Bearer Key）
            </label>
            <div className="relative">
              <KeyRound className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                id="pipiclaw-key"
                type={showKey ? "text" : "password"}
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value)}
                placeholder="pk_…"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                className="h-10 pl-8 pr-10 font-mono text-xs sm:h-9"
              />
              <button
                type="button"
                aria-label={showKey ? "隐藏密钥" : "显示密钥"}
                onClick={() => setShowKey((prev) => !prev)}
                className="absolute right-1 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground cursor-pointer"
              >
                {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </div>
          )}

          <Button type="submit" className="h-10 w-full" disabled={submitting}>
            {submitting ? "正在验证…" : "解锁工作台"}
          </Button>
        </form>

        <div className="mt-5 rounded-lg bg-secondary p-3">
          <div className="mb-1.5 text-xs font-medium text-muted-foreground">尚未签发密钥？在宿主机终端执行：</div>
          <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5">
            <code className="truncate font-mono text-xs text-foreground">{KEY_ADD_CMD}</code>
            <button
              type="button"
              onClick={copyCommand}
              aria-label="复制命令"
              className="flex size-8 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
              title="复制命令"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
            </button>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            会话凭据以 HttpOnly 签名 Cookie 保存在当前浏览器站点；移除密钥后所有浏览器会话立即失效。
          </p>
        </div>
      </div>
    </div>
  );
}
