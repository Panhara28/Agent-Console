import type { Finding } from "@agent-console/shared";
import { cn } from "@/lib/utils";

const TONES: Record<Finding["severity"], string> = {
  critical: "text-crit border-crit/40 bg-crit/15",
  high: "text-crit border-crit/30 bg-crit/10",
  medium: "text-warn border-warn/30 bg-warn/10",
  low: "text-info border-info/30 bg-info/10",
  info: "text-idle border-idle/30 bg-idle/10",
};

export function SeverityBadge({ severity }: Readonly<{ severity: Finding["severity"] }>) {
  return (
    <span
      className={cn(
        "rounded-full border px-2 py-0.5 text-xs font-medium capitalize",
        TONES[severity],
      )}
    >
      {severity}
    </span>
  );
}
