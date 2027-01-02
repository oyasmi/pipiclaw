import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Info,
  LoaderCircle,
  Stethoscope,
} from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api-client";
import { formatApiErrorZh } from "@/lib/labels";
import type { DoctorReport, DoctorSeverity } from "./settings-types";

function severityIcon(severity: DoctorSeverity) {
  switch (severity) {
    case "ok":
      return <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-success" />;
    case "warn":
      return <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-500" />;
    case "error":
      return <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-destructive" />;
    default:
      return <Info className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />;
  }
}

export function DoctorCard() {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<DoctorReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runDoctor = async () => {
    setOpen(true);
    setLoading(true);
    setError(null);
    try {
      const next = await api.getSettingsDoctor();
      setReport(next);
    } catch (err) {
      setError(formatApiErrorZh(err, "运行系统体检失败"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="rounded-lg border border-border/80 bg-card text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
        <button
          type="button"
          onClick={() => {
            if (!report && !loading) {
              void runDoctor();
            } else {
              setOpen((v) => !v);
            }
          }}
          className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
        >
          <Stethoscope className="size-3.5 shrink-0 text-primary-text" />
          <span className="font-medium text-foreground">系统体检（Doctor）</span>
          {report && (
            <div className="flex flex-wrap items-center gap-1">
              <Badge variant={report.ok ? (report.summary.warn > 0 ? "warning" : "success") : "destructive"}>
                {report.ok ? (report.summary.warn > 0 ? "存在提醒" : "全部正常") : "发现异常"}
              </Badge>
              <span className="text-[11px] tabular-nums text-muted-foreground">
                通过 {report.summary.ok}
                {report.summary.warn > 0 ? ` · 提醒 ${report.summary.warn}` : ""}
                {report.summary.error > 0 ? ` · 错误 ${report.summary.error}` : ""}
              </span>
            </div>
          )}
          <span className="ml-auto text-muted-foreground">
            {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          </span>
        </button>
        <Button type="button" size="sm" variant="outline" disabled={loading} onClick={() => void runDoctor()}>
          {loading && <LoaderCircle className="size-3.5 animate-spin" />}
          {report ? "重新体检" : "运行体检"}
        </Button>
      </div>

      {open && (
        <div className="border-t border-border/70 px-3 py-3 space-y-3">
          {loading && !report && (
            <div className="flex items-center justify-center gap-2 py-4 text-muted-foreground">
              <LoaderCircle className="size-4 animate-spin" /> 正在检查配置、凭据、模型与运行时健康状态…
            </div>
          )}

          {error && (
            <div className="rounded-md border border-destructive/30 bg-destructive/8 px-3 py-2 text-destructive">
              {error}
            </div>
          )}

          {report && (
            <div className="space-y-3">
              {report.sections.map((sec) => (
                <div key={sec.id} className="space-y-1.5">
                  <div className="font-medium text-foreground">{sec.title}</div>
                  <div className="divide-y divide-border/50 rounded-md border border-border/60 bg-secondary/30">
                    {sec.items.map((item, idx) => (
                      <div key={idx} className="flex items-start gap-2 px-2.5 py-2">
                        {severityIcon(item.severity)}
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="break-words text-foreground">{item.message}</div>
                          {item.hint && (
                            <div className="break-words text-[11px] text-muted-foreground">{item.hint}</div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
