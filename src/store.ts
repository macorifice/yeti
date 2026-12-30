// Storage and project rules shared by the MCP server and the dashboard.
import { readFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

// Data is stored in SQLite, next to the project unless PRODUCT_DESIGN_DB says otherwise
const here = dirname(fileURLToPath(import.meta.url));
export const DB_PATH = process.env.PRODUCT_DESIGN_DB ?? join(here, "..", "data", "yeti.sqlite");
// JSON file used by earlier versions; imported once if found next to the database
const LEGACY_JSON_PATH = join(dirname(DB_PATH), "db.json");

// Mandatory phases, in order. A project advances only when the current phase is complete.
export const PHASES = ["discovery", "definition", "prioritization", "flows", "verification"] as const;

export type Priority = "must" | "should" | "could" | "wont";

export type Requirement = {
  id: number;
  projectId?: number;
  jiraKey?: string; // set once the issue exists in Jira
  title: string;
  description: string;
  priority: Priority;
  status: "open" | "done";
  doneBySync?: boolean; // true when sync_tracker marked it done, so it may reopen
  createdAt: string;
};

export type Story = {
  id: number;
  projectId?: number;
  jiraKey?: string; // set once the issue exists in Jira
  requirementIds?: number[]; // requirements this story covers
  persona: string;
  goal: string;
  benefit: string;
  acceptanceCriteria: string[];
  criteriaDone?: boolean[]; // same order as acceptanceCriteria
  doneBySync?: boolean; // true when sync_tracker ticked the criteria, so it may reopen
  createdAt: string;
};

export type Project = {
  id: number;
  name: string;
  problem: string;
  users: string;
  goal: string;
  phase: number; // index into PHASES
  closed: boolean;
  archived?: boolean; // hidden from list_projects unless asked for
  mode?: "strict" | "free"; // missing when created before modes existed: treated as strict
  // The one tracker this project sends its work to. Set once, with set_project_tracker.
  tracker?: { kind: "jira" | "github"; target: string }; // Jira project key, or owner/repo
  rice: { name: string; score: number }[];
  flows: string[];
  createdAt: string;
};

// A design decision: what was chosen, why, and what was rejected
export type Decision = {
  id: number;
  projectId: number;
  title: string;
  decision: string;
  reason: string;
  alternatives?: string;
  createdAt: string;
};

export type DB = {
  projects: Project[];
  requirements: Requirement[];
  stories: Story[];
  decisions: Decision[];
  nextId: number;
  version: number;
};

let connection: DatabaseSync | undefined;

// One SQLite file. Each entity is stored as a JSON document in its own table, so the
// rest of the code keeps working with plain objects. Each save is one transaction.
function openDb(): DatabaseSync {
  if (connection) return connection;
  mkdirSync(dirname(DB_PATH), { recursive: true });
  const c = new DatabaseSync(DB_PATH);
  c.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS projects (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS requirements (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS stories (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS decisions (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  connection = c;
  return c;
}

// All callbacks run synchronously. Never hold a SQLite transaction across an await.
function transaction<T>(c: DatabaseSync, begin: "BEGIN" | "BEGIN IMMEDIATE", run: () => T): T {
  c.exec(begin);
  try {
    const result = run();
    c.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      c.exec("ROLLBACK");
    } catch {
      // SQLite may already have rolled back. Keep the original error.
    }
    throw err;
  }
}

function readVersion(c: DatabaseSync): number {
  const row = c.prepare("SELECT value FROM meta WHERE key = 'version'").get();
  if (!row) return 0; // SQLite databases created before versioning
  const version = Number(row.value);
  if (!Number.isSafeInteger(version) || version < 0 || String(version) !== row.value) {
    throw new Error("Invalid database version.");
  }
  return version;
}

// Read the token and all tables in the same transaction, even for read-only tools.
function readSnapshot(c: DatabaseSync): DB | undefined {
  const version = readVersion(c);
  const meta = c.prepare("SELECT value FROM meta WHERE key = 'nextId'").get();
  if (!meta) {
    if (version !== 0) throw new Error("Missing nextId in a versioned database.");
    return undefined;
  }
  const rows = <T>(table: string): T[] =>
    (c.prepare(`SELECT data FROM ${table} ORDER BY id`).all() as { data: string }[]).map((r) => JSON.parse(r.data) as T);
  return {
    projects: rows<Project>("projects"), requirements: rows<Requirement>("requirements"),
    stories: rows<Story>("stories"), decisions: rows<Decision>("decisions"),
    nextId: Number(meta.value), version,
  };
}

export async function loadDb(): Promise<DB> {
  const c = openDb();
  const snapshot = transaction(c, "BEGIN", () => readSnapshot(c));
  if (snapshot) return snapshot;

  let raw: string;
  try {
    raw = await readFile(LEGACY_JSON_PATH, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return { projects: [], requirements: [], stories: [], decisions: [], nextId: 1, version: 0 };
  }

  return transaction(c, "BEGIN IMMEDIATE", () => {
    // Another client may have initialized this file while we read db.json.
    const winner = readSnapshot(c);
    if (winner) return winner;
    const legacy = JSON.parse(raw) as Partial<DB>;
    if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) throw new Error("Invalid db.json.");
    const db: DB = {
      projects: legacy.projects ?? [], requirements: legacy.requirements ?? [],
      stories: legacy.stories ?? [], decisions: legacy.decisions ?? [],
      nextId: legacy.nextId ?? 1, version: 1,
    };
    writeSnapshot(c, db);
    return db;
  });
}

function writeSnapshot(c: DatabaseSync, db: DB): void {
  c.exec("DELETE FROM projects; DELETE FROM requirements; DELETE FROM stories; DELETE FROM decisions;");
  const put = (table: string, items: { id: number }[]) => {
    const stmt = c.prepare(`INSERT INTO ${table} (id, data) VALUES (?, ?)`);
    for (const item of items) stmt.run(item.id, JSON.stringify(item));
  };
  put("projects", db.projects);
  put("requirements", db.requirements);
  put("stories", db.stories);
  put("decisions", db.decisions);
  c.prepare(`
    INSERT INTO meta (key, value) VALUES ('nextId', ?), ('version', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(String(db.nextId), String(db.version));
}

export async function saveDb(db: DB): Promise<void> {
  const c = openDb();
  // Only advance the caller's token after COMMIT succeeds.
  db.version = transaction(c, "BEGIN IMMEDIATE", () => {
    if (readVersion(c) !== db.version) {
      throw new Error("Write conflict: local changes were not saved. Reload the database and check any tracker changes before reapplying edits.");
    }
    const version = db.version + 1;
    if (!Number.isSafeInteger(version)) throw new Error("Database version exhausted.");
    writeSnapshot(c, { ...db, version });
    return version;
  });
}

// What is still missing to complete the project's current phase
export function missingFor(db: DB, p: Project): string[] {
  const reqs = db.requirements.filter((r) => r.projectId === p.id);
  const stories = db.stories.filter((s) => s.projectId === p.id);
  switch (PHASES[p.phase]) {
    case "discovery":
      return [];
    case "definition":
      return [
        ...(reqs.length ? [] : ["at least one requirement (add_requirement with projectId)"]),
        ...(stories.length ? [] : ["at least one user story (add_user_story with projectId)"]),
      ];
    case "prioritization":
      return p.rice.length ? [] : ["at least one RICE scoring (prioritize_rice with projectId)"];
    case "flows":
      return p.flows.length ? [] : ["at least one flow diagram (map_user_flow with projectId)"];
    case "verification": {
      const covered = new Set(stories.flatMap((s) => s.requirementIds ?? []));
      return reqs
        .filter((r) => r.priority === "must")
        .flatMap((r) => [
          ...(r.status !== "done" ? [`unfinished must: "${r.title}" (id ${r.id})`] : []),
          ...(covered.has(r.id) ? [] : [`must without a user story: "${r.title}" (id ${r.id})`]),
        ]);
    }
  }
}
