import { memo, useEffect, useState } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn, formatAbsoluteTimeLocal, formatRelativeTimeZh } from "@/lib/utils";

/**
 * Self-contained relative timestamp that refreshes every 30s only while the timestamp is < 1 hour old,
 * preventing timeline-wide re-renders in long conversations.
 */
export const RelativeTime = memo(function RelativeTime({
  timestamp,
  className,
}: {
  timestamp: number;
  className?: string;
}) {
  const [, setTick] = useState(0);

  useEffect(() => {
    const ageSec = Math.floor(Date.now() / 1000) - timestamp;
    if (ageSec >= 3600) return;
    const timer = window.setInterval(() => {
      setTick((n) => n + 1);
      if (Math.floor(Date.now() / 1000) - timestamp >= 3600) {
        window.clearInterval(timer);
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [timestamp]);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={cn("px-1.5 text-[11px] tabular-nums select-none", className)}>
          {formatRelativeTimeZh(timestamp)}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom">{formatAbsoluteTimeLocal(timestamp)}</TooltipContent>
    </Tooltip>
  );
});
