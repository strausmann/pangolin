// Everything that is checked before a row is written: both schemas, the source
// file, the target database, and what the copy would leave behind. Messages
// name tables, columns and counts, never a value from a data row.
import { statSync } from "node:fs";
import type { Database } from "better-sqlite3";
import type { Client } from "pg";
import semver from "semver";
import { topologicalOrder } from "./order";
import type {
    Catalog,
    ColumnKind,
    ColumnMeta,
    Dialect,
    ForeignKeyMeta,
    TableMeta,
    UniqueMeta
} from "./types";

export type Finding = {
    code: string;
    severity: "error" | "warning";
    // empty when the finding is about a whole file or database
    table: string;
    column?: string;
    count?: number;
    message: string;
};

export type TableCopyPlan = {
    table: string;
    columns: {
        name: string;
        kind: ColumnKind;
        notNull: boolean;
        maxLength?: number;
    }[];
    primaryKey: string[];
    // from the Drizzle catalog: predicates are SQLite text, table-qualified
    uniques: UniqueMeta[];
    foreignKeys: ForeignKeyMeta[];
};

const JOURNAL = "versionMigrations";

// Never compared and never copied.
function isIgnored(table: string): boolean {
    return (
        table === JOURNAL ||
        table === "sqlite_sequence" ||
        table === "__drizzle_migrations" ||
        table.startsWith("sqlite_stat")
    );
}

function finding(
    code: string,
    severity: Finding["severity"],
    table: string,
    message: string,
    extra: Pick<Finding, "column" | "count"> = {}
): Finding {
    return { code, severity, table, ...extra, message };
}

const DATABASE_TYPES: Record<Dialect, Record<string, string>> = {
    pg: {
        PgVarchar: "character varying",
        PgText: "text",
        PgInteger: "integer",
        PgSerial: "integer",
        PgBigInt53: "bigint",
        PgBigSerial53: "bigint",
        PgBoolean: "boolean",
        PgReal: "real"
    },
    sqlite: {
        SQLiteText: "text",
        SQLiteInteger: "integer",
        SQLiteBoolean: "integer",
        SQLiteReal: "real"
    }
};

// The type affinity rules of SQLite, applied to a declared column type.
function affinity(declared: string): string {
    const type = declared.toLowerCase();
    if (type.includes("int")) {
        return "integer";
    }
    if (/char|clob|text/.test(type)) {
        return "text";
    }
    if (type === "" || type.includes("blob")) {
        return "blob";
    }
    return /real|floa|doub/.test(type) ? "real" : "numeric";
}

function typeName(type: string, maxLength: number | undefined): string {
    return maxLength === undefined ? type : `${type}(${maxLength})`;
}

function checkColumn(
    table: string,
    expected: ColumnMeta,
    live: ColumnMeta,
    dialect: Dialect
): Finding[] {
    const column = expected.name;
    const key = `${table}.${column}`;
    const severity = dialect === "pg" ? "error" : "warning";
    const type = DATABASE_TYPES[dialect][expected.type];
    if (!type) {
        throw new Error(`${key}: no database type for ${expected.type}`);
    }
    const findings: Finding[] = [];
    const wanted = dialect === "pg" ? typeName(type, expected.maxLength) : type;
    const found =
        dialect === "pg"
            ? typeName(live.type, live.maxLength)
            : affinity(live.type);
    if (wanted !== found) {
        findings.push(
            finding(
                "TYPE_MISMATCH",
                severity,
                table,
                `${key} is ${found}, expected ${wanted}`,
                { column }
            )
        );
    }
    if (expected.notNull !== live.notNull) {
        findings.push(
            finding(
                "NOT_NULL_MISMATCH",
                severity,
                table,
                `${key} should ${expected.notNull ? "" : "not "}be NOT NULL`,
                { column }
            )
        );
    }
    return findings;
}

function sameColumns(left: string[], right: string[]): boolean {
    return [...left].sort().join() === [...right].sort().join();
}

// Columns and being partial only: PostgreSQL rewrites the predicate text.
function checkUniques(expected: TableMeta, live: TableMeta): Finding[] {
    const signature = ({ columns, where }: UniqueMeta) =>
        JSON.stringify([[...columns].sort(), where !== undefined]);
    const describe = ({ columns, where }: UniqueMeta) =>
        `${where === undefined ? "" : "partial "}unique (${columns.join(", ")})`;
    const wanted = new Set(expected.uniques.map(signature));
    const found = new Set(live.uniques.map(signature));
    const unexpected = live.uniques
        .filter((unique) => !wanted.has(signature(unique)))
        .map((unique) =>
            finding(
                "UNEXPECTED_UNIQUE",
                "error",
                expected.name,
                `${expected.name} has a ${describe(unique)} that no check covers`
            )
        );
    const missing = expected.uniques
        .filter((unique) => !found.has(signature(unique)))
        .map((unique) =>
            finding(
                "MISSING_UNIQUE",
                "warning",
                expected.name,
                `${expected.name} has no ${describe(unique)}`
            )
        );
    return [...unexpected, ...missing];
}

function checkTable(
    expected: TableMeta,
    live: TableMeta,
    dialect: Dialect
): Finding[] {
    const table = expected.name;
    const findings: Finding[] = [];
    const others = new Map(live.columns.map((entry) => [entry.name, entry]));
    for (const column of expected.columns) {
        const other = others.get(column.name);
        others.delete(column.name);
        if (other) {
            findings.push(...checkColumn(table, column, other, dialect));
        } else {
            findings.push(
                finding(
                    "MISSING_COLUMN",
                    "error",
                    table,
                    `column ${table}.${column.name} is missing`,
                    { column: column.name }
                )
            );
        }
    }
    for (const column of others.keys()) {
        findings.push(
            finding(
                "EXTRA_COLUMN",
                "warning",
                table,
                `column ${table}.${column} is not part of the schema`,
                { column }
            )
        );
    }
    if (!sameColumns(expected.primaryKey, live.primaryKey)) {
        findings.push(
            finding(
                "PRIMARY_KEY_MISMATCH",
                dialect === "pg" ? "error" : "warning",
                table,
                `${table} has the primary key (${live.primaryKey.join(", ")}), expected (${expected.primaryKey.join(", ")})`
            )
        );
    }
    if (dialect === "pg") {
        findings.push(...checkUniques(expected, live));
    }
    return findings;
}

// expected is the Drizzle catalog of the dialect, live the introspected one.
export function checkSchema(
    expected: Catalog,
    live: Catalog,
    dialect: Dialect
): Finding[] {
    const findings: Finding[] = [];
    for (const table of expected.values()) {
        if (isIgnored(table.name)) {
            continue;
        }
        const other = live.get(table.name);
        findings.push(
            ...(other
                ? checkTable(table, other, dialect)
                : [
                      finding(
                          "MISSING_TABLE",
                          "error",
                          table.name,
                          `table ${table.name} is missing`
                      )
                  ])
        );
    }
    for (const name of live.keys()) {
        if (!expected.has(name) && !isIgnored(name)) {
            findings.push(
                finding(
                    "EXTRA_TABLE",
                    "warning",
                    name,
                    `table ${name} is not part of the schema`
                )
            );
        }
    }
    return findings;
}

// An absent count must not pass for zero: that would hide lost data.
function countOf(counts: Map<string, number>, key: string): number {
    const count = counts.get(key);
    if (count === undefined) {
        throw new Error(`no count for ${key}`);
    }
    return count;
}

export function planCopy(input: {
    pgExpected: Catalog;
    pgLive: Catalog;
    sqliteLive: Catalog;
    kinds: Map<string, ColumnKind>;
    rowCounts: Map<string, number>;
    nonNullCounts: Map<string, number>;
    skipTables: string[];
    acceptLoss: string[];
}): { plans: TableCopyPlan[]; findings: Finding[] } {
    const { pgLive, sqliteLive, kinds, nonNullCounts } = input;
    const skipped = new Set(input.skipTables);
    const accepted = new Set(input.acceptLoss);
    const findings: Finding[] = [];

    // A table or column that only the source has.
    function leftBehind(count: number, table: string, column?: string) {
        const name = column === undefined ? table : `${table}.${column}`;
        const extra = column === undefined ? {} : { column };
        if (count === 0) {
            const kind = column === undefined ? "TABLE" : "COLUMN";
            findings.push(
                finding(
                    `SOURCE_ONLY_${kind}`,
                    "warning",
                    table,
                    `${name} is only in the source and empty, not copied`,
                    extra
                )
            );
            return;
        }
        const isAccepted = accepted.has(name) || accepted.has(table);
        findings.push(
            finding(
                "DATA_LOSS",
                isAccepted ? "warning" : "error",
                table,
                `${name} is only in the source and holds ${count} values that are not copied` +
                    (isAccepted ? "" : ` (--accept-loss ${name})`),
                { ...extra, count }
            )
        );
    }

    for (const source of sqliteLive.values()) {
        const table = source.name;
        if (isIgnored(table)) {
            continue;
        }
        if (skipped.has(table)) {
            const count = countOf(input.rowCounts, table);
            findings.push(
                finding(
                    "SKIPPED_LOG",
                    "warning",
                    table,
                    `${table} is skipped, ${count} rows are not copied`,
                    { count }
                )
            );
            continue;
        }
        const target = pgLive.get(table);
        if (!target) {
            leftBehind(countOf(input.rowCounts, table), table);
            continue;
        }
        const names = new Set(target.columns.map((column) => column.name));
        for (const { name } of source.columns) {
            if (!names.has(name)) {
                const count = countOf(nonNullCounts, `${table}.${name}`);
                leftBehind(count, table, name);
            }
        }
    }

    const plans: TableCopyPlan[] = [];
    for (const table of topologicalOrder(pgLive)) {
        const source = sqliteLive.get(table);
        if (!source || isIgnored(table) || skipped.has(table)) {
            continue;
        }
        const target = pgLive.get(table)!;
        const inSource = new Set(source.columns.map((column) => column.name));
        const columns = target.columns
            .filter((column) => inSource.has(column.name))
            .map(({ name, notNull, maxLength }) => {
                const kind = kinds.get(`${table}.${name}`);
                if (!kind) {
                    throw new Error(`no column kind for ${table}.${name}`);
                }
                return {
                    name,
                    kind,
                    notNull,
                    ...(maxLength !== undefined && { maxLength })
                };
            });
        const copied = new Set(columns.map((column) => column.name));
        const isCopied = (names: string[]) =>
            names.every((name) => copied.has(name));
        const uniques = input.pgExpected.get(table)?.uniques ?? [];
        const foreignKeys = target.foreignKeys.filter((key) =>
            isCopied(key.columns)
        );
        for (const key of foreignKeys) {
            if (!skipped.has(key.refTable)) {
                continue;
            }
            // at most this many rows have the whole key set
            const count = Math.min(
                ...key.columns.map((name) =>
                    countOf(nonNullCounts, `${table}.${name}`)
                )
            );
            if (count > 0) {
                const column = key.columns.join(", ");
                findings.push(
                    finding(
                        "SKIPPED_PARENT",
                        "error",
                        table,
                        `${table}.${column} references the skipped table ${key.refTable} in ${count} rows`,
                        { column, count }
                    )
                );
            }
        }
        plans.push({
            table,
            columns,
            primaryKey: target.primaryKey,
            uniques: uniques.filter((unique) => isCopied(unique.columns)),
            foreignKeys
        });
    }
    return { plans, findings };
}

export function checkJournalMode(db: Database): Finding[] {
    const [row] = db.pragma("journal_mode") as { journal_mode: string }[];
    if (row.journal_mode.toLowerCase() !== "wal") {
        return [];
    }
    return [
        finding(
            "SOURCE_WAL",
            "error",
            "",
            "the source is in WAL mode: stop Pangolin cleanly and switch a copy to journal_mode=DELETE"
        )
    ];
}

function fileSize(path: string): number | undefined {
    return statSync(path, { throwIfNoEntry: false })?.size;
}

// Run this before opening the database, which may otherwise try to recover it.
export function checkHotJournal(
    path: string,
    sizeOf: (path: string) => number | undefined = fileSize
): Finding[] {
    return ["-journal", "-wal"]
        .filter((suffix) => (sizeOf(path + suffix) ?? 0) > 0)
        .map((suffix) =>
            finding(
                "SOURCE_HOT_JOURNAL",
                "error",
                "",
                `a non-empty ${suffix} file lies next to the source: stop Pangolin cleanly and copy again`
            )
        );
}

export function checkIntegrity(db: Database): Finding[] {
    let problems: number;
    try {
        const rows = db.pragma("integrity_check") as {
            integrity_check: string;
        }[];
        problems = rows.filter((row) => row.integrity_check !== "ok").length;
    } catch (error) {
        const { code } = error as { code?: unknown };
        if (!String(code).startsWith("SQLITE_CORRUPT")) {
            throw error;
        }
        problems = 1;
    }
    if (problems === 0) {
        return [];
    }
    // the report of SQLite itself may quote data, so only its size is kept
    return [
        finding(
            "SOURCE_INTEGRITY",
            "error",
            "",
            `PRAGMA integrity_check reports ${problems} problems`,
            { count: problems }
        )
    ];
}

// The copy pages by rowid, so every copied table needs one.
export function checkWithoutRowid(
    db: Database,
    tables: Iterable<string>
): Finding[] {
    const rows = db
        .prepare(
            `SELECT name FROM pragma_table_list
             WHERE schema = 'main' AND type = 'table' AND wr = 1`
        )
        .all() as { name: string }[];
    const copied = new Set(tables);
    return rows
        .filter(({ name }) => copied.has(name))
        .map(({ name }) =>
            finding(
                "SOURCE_WITHOUT_ROWID",
                "error",
                name,
                `${name} is a WITHOUT ROWID table`
            )
        );
}

export function checkSourceVersion(
    db: Database,
    appVersion: string
): Finding[] {
    const rows = db.prepare(`SELECT version FROM "${JOURNAL}"`).all() as {
        version: string;
    }[];
    const newer = rows.some(
        ({ version }) =>
            !semver.valid(version) || semver.gt(version, appVersion)
    );
    if (!newer) {
        return [];
    }
    return [
        finding(
            "SOURCE_NEWER",
            "warning",
            JOURNAL,
            `the source was migrated by a version newer than ${appVersion}`
        )
    ];
}

// Pangolin's own setup writes the journal, so it proves the schema was set up.
export async function checkTargetJournal(client: Client): Promise<Finding[]> {
    const table = await client.query(
        `SELECT to_regclass('public."${JOURNAL}"') IS NOT NULL AS found`
    );
    let found = table.rows[0].found;
    if (found) {
        const entries = await client.query(
            `SELECT EXISTS (SELECT 1 FROM public."${JOURNAL}") AS found`
        );
        found = entries.rows[0].found;
    }
    if (found) {
        return [];
    }
    return [
        finding(
            "TARGET_NO_JOURNAL",
            "error",
            JOURNAL,
            "the target has no migration journal: run the migrations of the PostgreSQL image first"
        )
    ];
}

export function checkTargetEmpty(
    counts: Map<string, number>,
    truncate: boolean
): Finding[] {
    return [...counts]
        .filter(([table, count]) => count > 0 && !isIgnored(table))
        .map(([table, count]) =>
            finding(
                "TARGET_NOT_EMPTY",
                truncate ? "warning" : "error",
                table,
                `target table ${table} holds ${count} rows` +
                    (truncate ? ", they get truncated" : " (--truncate)"),
                { count }
            )
        );
}
