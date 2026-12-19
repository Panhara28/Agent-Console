import {
  Ban,
  CircleCheck,
  CircleDashed,
  CircleDot,
  LoaderCircle,
  OctagonAlert,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

const TONES = {
  ok: "text-ok border-ok/30 bg-ok/10",
  crit: "text-crit border-crit/30 bg-crit/10",
  info: "text-info border-info/30 bg-info/10",
  idle: "text-idle border-idle/30 bg-idle/10",
};

/** One place decides what every status looks like: tone and icon, never colour alone. */
const STATUS = {
  queued: ["idle", CircleDashed],
  running: ["info", LoaderCircle],
  succeeded: ["ok", CircleCheck],
  failed: ["crit", OctagonAlert],
  active: ["ok", CircleCheck],
  disabled: ["idle", Ban],
  open: ["info", CircleDot],
  fixing: ["info", LoaderCircle],
  fixed: ["ok", CircleCheck],
  ignored: ["idle", Ban],
} satisfies Record<string, [keyof typeof TONES, LucideIcon]>;

export function StatusBadge({ status }: Readonly<{ status: keyof typeof STATUS }>) {
  const [tone, Icon] = STATUS[status];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium capitalize",
        TONES[tone as keyof typeof TONES],
      )}
    >
      <Icon className="size-3" />
      {status}
    </span>
  );
}
