"use client";
import { useEffect, useState } from "react";
import * as Y from "yjs";
import { readTasks, readTimeline, type Task, type TimelineEntry } from "@incident-room/shared";

/** Re-render whenever anything in the document changes, and return the plain timeline and task lists. */
export function useIncidentData(doc: Y.Doc): { timeline: TimelineEntry[]; tasks: Task[] } {
  const [, tick] = useState(0);
  useEffect(() => {
    const on = () => tick((n) => n + 1);
    doc.on("update", on);
    return () => doc.off("update", on);
  }, [doc]);
  return { timeline: readTimeline(doc), tasks: readTasks(doc) };
}
