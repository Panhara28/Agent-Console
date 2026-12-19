"use client";

import { RUN_STAGES, type Run, type RunStage } from "@agent-console/shared";
import { type Edge, type Node, Position, ReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useTheme } from "next-themes";
import { words } from "@/lib/format";
import { cn } from "@/lib/utils";

type StageState = "done" | "queued" | "running" | "succeeded" | "failed" | "waiting" | "not used";

const STYLES: Record<StageState, string> = {
  done: "!border-ok/50 !bg-ok/10",
  succeeded: "!border-ok/50 !bg-ok/10",
  running: "!border-info !bg-info/15",
  queued: "!border-idle !bg-idle/10",
  failed: "!border-crit !bg-crit/10",
  waiting: "",
  "not used": "opacity-45",
};

export function stageState(run: Run, stage: RunStage, current: RunStage): StageState {
  // A security review and an explanation have only one stage.
  if (run.type === "security_review" || run.type === "explain_finding") {
    return stage === "security_review" ? run.status : "not used";
  }
  const offset = RUN_STAGES.indexOf(stage) - RUN_STAGES.indexOf(current);
  if (offset === 0) return run.status;
  return offset < 0 ? "done" : "waiting";
}

export function Pipeline({ run, stage }: Readonly<{ run: Run; stage: RunStage }>) {
  const { resolvedTheme } = useTheme();
  const nodes: Node[] = RUN_STAGES.map((name, index) => {
    const state = stageState(run, name, stage);
    return {
      id: name,
      position: { x: index * 160, y: 0 },
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      className: cn("!w-32 !rounded-lg", STYLES[state]),
      data: {
        label: (
          <>
            <span className="block font-medium capitalize">{words(name)}</span>
            <span className="block text-[10px] text-muted-foreground">{state}</span>
          </>
        ),
      },
    };
  });
  const edges: Edge[] = RUN_STAGES.slice(1).map((name, index) => ({
    id: name,
    source: RUN_STAGES[index] as string,
    target: name,
  }));

  return (
    <div className="h-28" aria-label="Pipeline" role="group">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        forceColorMode={resolvedTheme === "light" ? "light" : "dark"}
        style={{ background: "transparent" }}
        fitView
        fitViewOptions={{ padding: 0.05 }}
        minZoom={0.2}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        elementsSelectable={false}
        panOnDrag={false}
        zoomOnScroll={false}
        zoomOnPinch={false}
        zoomOnDoubleClick={false}
        preventScrolling={false}
      />
    </div>
  );
}
