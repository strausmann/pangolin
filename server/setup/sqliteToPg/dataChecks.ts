// Finds the rows PostgreSQL would reject, in the SQLite source and with SQL
// only. Nothing but counts and row ids leaves the database: no finding carries
// a value from a row.
import type { Database } from "better-sqlite3";
import { quoteIdent } from "./introspect";
import { finding, type Finding, type TableCopyPlan } from "./preflight";

export type DataCheck = {
    code: string;
    table: string;
    column?: string;
    sql: string;
    // set for a check that looks at one row at a time, so that all of them
    // can share one scan per table
    scan?: { condition: string; kept?: string };
};

// rows that a --drop-rows rule leaves out, by table
export type Excluded = Map<string, Set<bigint>>;

type ForeignKey = TableCopyPlan["foreignKeys"][number];
type Key = TableCopyPlan["uniques"][number];

const PROBLEMS: Record<string, string> = {
    BAD_BOOLEAN: "a value that is not 0 or 1",
    BAD_INT4: "a value that is not a 32 bit integer",
    BAD_INT8: "a value that is not an integer",
    BAD_REAL: "a value that is not a number a real column can hold",
    BAD_TEXT: "a blob",
    NUL_CHARACTER: "a zero character",
    TOO_LONG: "a text that is too long",
    NULL_IN_NOT_NULL: "NULL in a NOT NULL column",
    DUPLICATE_KEY: "rows repeat a key",
    ORPHAN: "rows without a parent row",
    SOURCE_FOREIGN_KEY: "rows that break a foreign key of the source"
};

// The range of a PostgreSQL real, measured against PostgreSQL 18.7 on the way
// the copy takes: SQLite writes a number into JSON with 15 digits, and that
// text is what PostgreSQL rounds. From REAL_OVERFLOW on it rounds to infinity,
// below REAL_UNDERFLOW (but not zero) to zero, and both are errors.
const REAL_OVERFLOW = 3.402823567797335e38;
const REAL_UNDERFLOW = 7.006492321624085e-46;

function quoteText(value: string): string {
    return `'${value.replaceAll("'", "''")}'`;
}

// undefined while no row of the table is excluded
function keptRows(
    rowid: string,
    rows: Set<bigint> | undefined
): string | undefined {
    if (!rows?.size) {
        return undefined;
    }
    return `${rowid} NOT IN (SELECT value FROM json_each('[${[...rows].join()}]'))`;
}

export function whereClause(...conditions: (string | undefined)[]): string {
    const given = conditions.filter((condition) => condition !== undefined);
    return given.length ? ` WHERE ${given.join(" AND ")}` : "";
}

function valueConditions(
    { kind, notNull, maxLength }: TableCopyPlan["columns"][number],
    ref: string
): [string, string][] {
    const type = `typeof(${ref})`;
    const notInteger = `${type} NOT IN ('null', 'integer')`;
    const conditions: [string, string][] = [];
    if (kind === "bool") {
        conditions.push([
            "BAD_BOOLEAN",
            `${notInteger} OR ${ref} NOT IN (0, 1)`
        ]);
    } else if (kind === "int4") {
        conditions.push([
            "BAD_INT4",
            `${notInteger} OR ${ref} NOT BETWEEN -2147483648 AND 2147483647`
        ]);
    } else if (kind === "int8") {
        conditions.push(["BAD_INT8", notInteger]);
    } else if (kind === "real") {
        conditions.push([
            "BAD_REAL",
            `${type} NOT IN ('null', 'integer', 'real')` +
                ` OR ${ref} >= ${REAL_OVERFLOW} OR ${ref} <= -${REAL_OVERFLOW}` +
                ` OR (${ref} <> 0 AND ${ref} > -${REAL_UNDERFLOW} AND ${ref} < ${REAL_UNDERFLOW})`
        ]);
    } else {
        conditions.push(
            ["BAD_TEXT", `${type} = 'blob'`],
            ["NUL_CHARACTER", `instr(${ref}, char(0)) > 0`]
        );
    }
    if (maxLength !== undefined) {
        conditions.push(["TOO_LONG", `length(${ref}) > ${maxLength}`]);
    }
    if (notNull) {
        conditions.push(["NULL_IN_NOT_NULL", `${ref} IS NULL`]);
    }
    return conditions;
}

// Compares the way PostgreSQL will after the conversion: byte by byte, and
// text as text even if the source column holds a number. The parent column
// stays bare, so that its index can be used.
function orphanCondition(
    plan: TableCopyPlan,
    key: ForeignKey,
    excluded: Excluded
): string {
    const table = quoteIdent(plan.table);
    const kinds = new Map(plan.columns.map(({ name, kind }) => [name, kind]));
    const refs = key.columns.map((name) => `${table}.${quoteIdent(name)}`);
    const matches = key.columns.map((name, index) => {
        const value =
            kinds.get(name) === "text"
                ? `CAST(${refs[index]} AS TEXT)`
                : refs[index];
        return `"_parent".${quoteIdent(key.refColumns[index])} = ${value} COLLATE BINARY`;
    });
    const kept = keptRows(`"_parent"._rowid_`, excluded.get(key.refTable));
    // as with MATCH SIMPLE, a key with a NULL column is not checked
    return [
        ...refs.map((ref) => `${ref} IS NOT NULL`),
        `NOT EXISTS (SELECT 1 FROM ${quoteIdent(key.refTable)} AS "_parent"` +
            `${whereClause(...matches, kept)})`
    ].join(" AND ");
}

// The primary key first, then the uniques, as far as they are copied.
export function keysOf(plan: TableCopyPlan): Key[] {
    const copied = new Set(plan.columns.map(({ name }) => name));
    return [{ columns: plan.primaryKey }, ...plan.uniques].filter(
        ({ columns }) =>
            columns.length > 0 && columns.every((name) => copied.has(name))
    );
}

// FROM to HAVING: the groups of rows that share a key. A row with a NULL in the
// key repeats nothing, and a partial unique only covers its predicate.
export function duplicateGroups(
    plan: TableCopyPlan,
    { columns, where }: Key,
    excluded: Excluded
): string {
    const table = quoteIdent(plan.table);
    const refs = columns.map((name) => `${table}.${quoteIdent(name)}`);
    const conditions = whereClause(
        keptRows(`${table}._rowid_`, excluded.get(plan.table)),
        ...refs.map((ref) => `${ref} IS NOT NULL`),
        // the predicate is qualified with the table name: no alias here
        where === undefined ? undefined : `(${where})`
    );
    const grouped = refs.map((ref) => `${ref} COLLATE BINARY`).join(", ");
    return `FROM ${table}${conditions} GROUP BY ${grouped} HAVING count(*) > 1`;
}

// The violations SQLite itself finds, as rows of "_violation". "copied" tells
// whether every column of the broken key is one that gets copied.
export function sourceViolations(
    plan: TableCopyPlan,
    excluded: Excluded
): { from: string; kept?: string; copied: string } {
    const table = quoteText(plan.table);
    const names = plan.columns.map(({ name }) => quoteText(name)).join(", ");
    const kept = keptRows(`"_violation".rowid`, excluded.get(plan.table));
    return {
        from: `FROM pragma_foreign_key_check(${table}) AS "_violation"`,
        ...(kept !== undefined && { kept }),
        copied:
            `NOT EXISTS (SELECT 1 FROM pragma_foreign_key_list(${table}) AS "_key" ` +
            `WHERE "_key".id = "_violation".fkid AND "_key"."from" NOT IN (${names}))`
    };
}

// The checks of one table over the rows that are not excluded. plans is needed
// to tell whether the parent of a foreign key is copied at all.
export function tableChecks(
    plan: TableCopyPlan,
    plans: TableCopyPlan[],
    excluded: Excluded
): DataCheck[] {
    const { table } = plan;
    const from = quoteIdent(table);
    const kept = keptRows(`${from}._rowid_`, excluded.get(table));
    const rowCheck = (
        code: string,
        column: string,
        condition: string
    ): DataCheck => ({
        code,
        table,
        column,
        sql: `SELECT count(*) AS n FROM ${from}${whereClause(kept, `(${condition})`)}`,
        scan: { condition, ...(kept !== undefined && { kept }) }
    });

    const values = plan.columns.flatMap((column) =>
        valueConditions(column, `${from}.${quoteIdent(column.name)}`).map(
            ([code, condition]) => rowCheck(code, column.name, condition)
        )
    );
    const orphans = plan.foreignKeys
        .filter((key) => plans.some((other) => other.table === key.refTable))
        .map((key) =>
            rowCheck(
                "ORPHAN",
                key.columns.join(", "),
                orphanCondition(plan, key, excluded)
            )
        );
    const duplicates = keysOf(plan).map((key) => ({
        code: "DUPLICATE_KEY",
        table,
        column: key.columns.join(", "),
        // counts the rows too many, one row of each group stays
        sql:
            `SELECT coalesce(sum("size" - 1), 0) AS n FROM ` +
            `(SELECT count(*) AS "size" ${duplicateGroups(plan, key, excluded)})`
    }));
    const violations = sourceViolations(plan, excluded);
    const source = {
        code: "SOURCE_FOREIGN_KEY",
        table,
        // a row that breaks two keys counts once
        sql:
            `SELECT count(DISTINCT CASE WHEN ${violations.copied} THEN "_violation".rowid END) AS n, ` +
            `count(DISTINCT CASE WHEN NOT ${violations.copied} THEN "_violation".rowid END) AS other ` +
            `${violations.from}${whereClause(violations.kept)}`
    };
    return [...values, ...orphans, ...duplicates, source];
}

export function buildDataChecks(plans: TableCopyPlan[]): DataCheck[] {
    return plans.flatMap((plan) => tableChecks(plan, plans, new Map()));
}

// One statement per table for all checks that look at single rows.
function scanCounts(db: Database, checks: DataCheck[]): Map<DataCheck, number> {
    const scans = new Map<string, DataCheck[]>();
    for (const check of checks) {
        if (check.scan) {
            const key = JSON.stringify([check.table, check.scan.kept]);
            scans.set(key, [...(scans.get(key) ?? []), check]);
        }
    }
    const counts = new Map<DataCheck, number>();
    for (const group of scans.values()) {
        const selected = group.map(
            ({ scan }, index) =>
                `count(*) FILTER (WHERE ${scan!.condition}) AS n${index}`
        );
        const row = db
            .prepare(
                `SELECT ${selected.join(", ")} ` +
                    `FROM ${quoteIdent(group[0].table)}${whereClause(group[0].scan!.kept)}`
            )
            .get() as Record<string, number>;
        group.forEach((check, index) => counts.set(check, row[`n${index}`]));
    }
    return counts;
}

export function runDataChecks(db: Database, checks: DataCheck[]): Finding[] {
    const counts = scanCounts(db, checks);
    const findings: Finding[] = [];
    for (const check of checks) {
        const { code, table, column } = check;
        const row = check.scan
            ? { n: counts.get(check)!, other: 0 }
            : (db.prepare(check.sql).get() as { n: number; other?: number });
        const name = column === undefined ? table : `${table}.${column}`;
        const extra = column === undefined ? {} : { column };
        if (row.n > 0) {
            const problem =
                code === "DUPLICATE_KEY" ||
                code === "ORPHAN" ||
                code === "SOURCE_FOREIGN_KEY"
                    ? `${row.n} ${PROBLEMS[code]}`
                    : `${PROBLEMS[code]} in ${row.n} rows`;
            findings.push(
                finding(
                    code,
                    "error",
                    table,
                    `${name}: ${problem} (--drop-rows ${table}:${code})`,
                    { ...extra, count: row.n }
                )
            );
        }
        if (row.other) {
            findings.push(
                finding(
                    code,
                    "warning",
                    table,
                    `${name}: ${row.other} ${PROBLEMS[code]}, on columns that are not copied`,
                    { ...extra, count: row.other }
                )
            );
        }
    }
    return findings;
}
