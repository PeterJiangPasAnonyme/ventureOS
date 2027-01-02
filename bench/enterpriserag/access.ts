/**
 * Who may read each benchmark document. The corpus names owners, participants and
 * confidential pages but has no permissions, so these rules turn what it says into some:
 *
 *   Email         the mailbox owner and the colleagues on the thread
 *   Confluence    the owning team when the page is restricted or has no label
 *   Google Drive  owner and collaborators for personal files; the owning team for the
 *                 finance, legal and people folders
 *   Slack         the owning team for the finance and people channels
 *   Everything else, and the rest of the above, is open to the company.
 *
 * The Slack, shared-folder and "everything else" rules are our choice: the data is silent.
 * A name that is not in the directory gets no access, so a file may end up with no readers.
 */
import fs from "fs";
import path from "path";
import { eq } from "drizzle-orm";
import { personPrincipal, teamPrincipal, type Viewer } from "../../src/lib/access";
import { getDb } from "../../src/lib/db";
import { users } from "../../src/lib/db/schema";

/** Directory departments, grouped the way documents name their owning team. */
const TEAM_OF: Record<string, string> = {
  Engineering: "engineering",
  "Infrastructure & SRE": "engineering",
  "Applied ML / Research": "engineering",
  "Developer Experience": "engineering",
  Product: "product",
  "Design / UX": "product",
  "Solutions Engineering / Professional Services": "go-to-market",
  Sales: "go-to-market",
  Marketing: "go-to-market",
  "Customer Success & Support": "customer-success",
  "Security & Compliance": "security",
  Finance: "finance-legal",
  Legal: "finance-legal",
  People: "people-ops",
  "Operations / IT": "operations",
};
const PRIVATE_AREAS: Record<string, string> = {
  finance: "finance-legal",
  "finance-and-legal": "finance-legal",
  "people-ops": "people-ops",
};

/**
 * Stands for the benchmark itself, which must search everything to be comparable with
 * earlier versions. It is stored on each restricted document like any other reader, so the
 * app has no way around its own rule, and no membership can produce this name.
 */
const BENCHMARK = "service:benchmark";
export const BENCHMARK_USER = { email: "benchmark@redwoodinference.com", name: "Benchmark runner" };

export interface Employee {
  name: string;
  email: string;
  team: string;
}
export interface BenchDocument {
  source: string;
  path: string;
  doc: Record<string, unknown>;
}

const key = (name: unknown) =>
  String(name ?? "").normalize("NFD").replace(/[\u0300-\u036f'’.]/g, "").toLowerCase().replace(/[^a-z]+/g, "_").replace(/^_|_$/g, "");

let directory: Employee[] | undefined;
export function employees(): Employee[] {
  if (directory) return directory;
  const found: Employee[] = [];
  let team = "";
  let name = "";
  for (const line of fs.readFileSync(path.join(__dirname, "data", "employee_directory.yaml"), "utf8").split("\n")) {
    const department = line.match(/^ {2}(\S.*):\s*$/)?.[1].replace(/"/g, "");
    if (department) {
      team = TEAM_OF[department];
      if (!team) throw new Error(`No team for department ${department}`);
    }
    name = line.match(/^\s+- name:\s*"?(.*?)"?\s*$/)?.[1] ?? name;
    const email = line.match(/^\s+email:\s*"?(.*?)"?\s*$/)?.[1];
    if (email) found.push({ name, email: email.toLowerCase(), team });
  }
  return (directory = found);
}

let byName: Map<string, string[]> | undefined;
function people(names: unknown[]): string[] {
  if (!byName) {
    byName = new Map();
    for (const e of employees()) byName.set(key(e.name), [...(byName.get(key(e.name)) ?? []), e.email]);
  }
  // Two colleagues with one name cannot be told apart, so neither gets access.
  return names.flatMap((n) => {
    const match = byName!.get(key(n)) ?? [];
    return match.length === 1 ? [personPrincipal(match[0])] : [];
  });
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value ? [value] : []);

/** Null means the whole company. */
export function accessFor({ source, path: file, doc }: BenchDocument): string[] | null {
  const only = (readers: string[]) => [BENCHMARK, ...Array.from(new Set(readers)).sort()];
  const folders = file.split("/");
  if (source === "gmail") return only(people([doc.mailbox_owner, ...list(doc.participants_internal)]));
  if (source === "confluence") {
    if (doc.confidentiality === "internal") return null;
    return only(doc.owner_team ? [teamPrincipal(String(doc.owner_team))] : []);
  }
  if (source === "google_drive" && (folders[1] === "users" || doc.drive_area === "users")) {
    return only(people([doc.owner, ...list(doc.collaborators)]));
  }
  if (source === "google_drive" || source === "slack") {
    const team = PRIVATE_AREAS[String(doc.channel)] ?? folders.map((f) => PRIVATE_AREAS[f]).find(Boolean);
    return team ? only([teamPrincipal(team)]) : null;
  }
  return null;
}

/** Sees every document, and owns the runs it makes so no employee can open them. */
export async function benchmarkViewer(orgId: string): Promise<Viewer> {
  const [user] = await getDb().select().from(users).where(eq(users.email, BENCHMARK_USER.email));
  if (!user) throw new Error("Run `npm run bench:access` first");
  return { orgId, userId: user.id, principals: [BENCHMARK] };
}
