"use client";

import Link from "next/link";
import { getJson, ListPage, ModuleShell } from "@/components/navigation/RecordList";
import { cardSurfaceClass } from "@/components/finance/statements/shared";
import { projectsSidebarConfig } from "@/config/sidebar/projects";
import { PROJECT_STATUS_VALUES } from "@/lib/constants/statuses";
import { dateLabel, stateLabel } from "@/lib/navigation/listText";

const load = async () => (await getJson("/api/projects")).data as any[];

export default function ProjectBoardPage() {
  return (
    <ModuleShell sections={projectsSidebarConfig} module="Projects" page="Board">
      <ListPage title="Board" subtitle="Projects by status. Open one to change it." load={load}>
        {(projects) => (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-5">
            {PROJECT_STATUS_VALUES.map((status) => {
              const cards = projects.filter((p) => p.status === status);
              return (
                <section key={status} aria-label={stateLabel(status)} className="min-w-0 space-y-2">
                  <h2 className="flex justify-between text-sm font-medium">{stateLabel(status)}<span className="font-mono text-muted-foreground">{cards.length}</span></h2>
                  {cards.map((p) => (
                    <Link key={p._id} href={`/projects/${p._id}`} className={`${cardSurfaceClass} block space-y-1 p-3 text-sm hover:bg-accent`}>
                      <span className="block truncate font-medium">{p.name}</span>
                      <span className="block text-xs text-muted-foreground">{p.progress ?? 0}% done{p.dueDate ? `, due ${dateLabel(p.dueDate)}` : ""}</span>
                    </Link>
                  ))}
                  {cards.length === 0 && <p className="border border-dashed border-border p-3 text-xs text-muted-foreground">None</p>}
                </section>
              );
            })}
          </div>
        )}
      </ListPage>
    </ModuleShell>
  );
}
