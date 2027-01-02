"use client";

import { useState } from "react";
import { Eye } from "lucide-react";
import type { Person } from "@/lib/org";

const teamLabel = (team: string) =>
  team.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());

/** For admins: pick a colleague and see the app with their permissions. */
export function ViewAs({ members, current }: { members: Person[]; current: Person | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  const change = async (userId: string | null) => {
    setBusy(true);
    setError(false);
    const res = await fetch("/api/view-as", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId }),
    }).catch(() => null);
    // A full reload, so nothing the previous person could see stays on screen.
    if (res?.ok) return window.location.reload();
    setBusy(false);
    setError(true);
  };

  const groups = new Map<string, Person[]>();
  for (const m of members) {
    const key = m.teams.length ? teamLabel(m.teams[0]) : "No team";
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }

  return (
    <div className="flex items-center gap-2 border-b bg-amber-50 px-6 py-2 text-sm text-amber-950 dark:bg-amber-950/40 dark:text-amber-100">
      <Eye className="h-4 w-4 shrink-0" />
      <label htmlFor="view-as">View as</label>
      <select
        id="view-as"
        value={current?.id ?? ""}
        disabled={busy}
        onChange={(e) => change(e.target.value || null)}
        className="h-8 rounded-md border border-input bg-background px-2 text-sm text-foreground"
      >
        <option value="">Myself</option>
        {Array.from(groups.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([team, people]) => (
            <optgroup key={team} label={team}>
              {people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name ?? p.email}
                </option>
              ))}
            </optgroup>
          ))}
      </select>
      <span className="truncate text-xs">
        {error
          ? "Could not switch. Try again."
          : current
            ? `Showing only what ${current.name ?? current.email} can see${current.teams.length ? ` (${current.teams.map(teamLabel).join(", ")})` : ""}.`
            : "Showing what you can see."}
      </span>
    </div>
  );
}
