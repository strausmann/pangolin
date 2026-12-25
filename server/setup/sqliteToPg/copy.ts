// Copies one table. SQLite turns a batch of rows into one JSON text and
// PostgreSQL turns that text into rows, so JavaScript never parses a value:
// large integers stay exact. One batch is in memory at a time and every batch
// is one transaction.
//
// No value of a row leaves this file in an error or a log line.
import { isUtf8 } from "node:buffer";
import type { Database } from "better-sqlite3";
import type { Client } from "pg";
import { quoteIdent } from "./introspect";
import type { TableCopyPlan } from "./preflight";

// A batch ends early once the values in it reach this size, so that wide rows
// cannot grow the JSON text past what Node.js and SQLite can hold. Escaping
// makes a value at most six times as long. A row above the limit goes alone.
const MAX_BATCH_BYTES = 16 * 1024 * 1024;

// selected next to the columns, so it must not be the name of one
const ROWID = `"copy:rowid"`;

type Pages = { first: string; next: string };

function quoteText(value: string): string {
    return `'${value.replaceAll("'", "''")}'`;
}

function columnList({ columns }: TableCopyPlan): string {
    return columns.map(({ name }) => quoteIdent(name)).join(", ");
}

// The rows of one batch in rowid order, wrapped by select. The parameters are
// (limit) or (lastRowid, limit), plus @excluded as a JSON array of rowids.
function pages(
    plan: TableCopyPlan,
    values: string,
    select: (page: string) => string
): Pages {
    const sql = (after: string) =>
        select(
            `SELECT _rowid_ AS ${ROWID}, ${values} FROM ${quoteIdent(plan.table)} ` +
                `WHERE ${after}_rowid_ NOT IN (SELECT value FROM json_each(@excluded)) ` +
                `ORDER BY _rowid_ LIMIT ?`
        );
    return { first: sql(""), next: sql("_rowid_ > ? AND ") };
}

export function buildSelectSql(plan: TableCopyPlan): Pages {
    const pairs = plan.columns
        .map(({ name }) => `${quoteText(name)}, ${quoteIdent(name)}`)
        .join(", ");
    return pages(
        plan,
        columnList(plan),
        (page) =>
            `SELECT CAST(json_group_array(json_object(${pairs})) AS BLOB) AS "json" FROM (${page})`
    );
}

// How many of the next rows make up a batch, and their rowid range.
function buildSizeSql(plan: TableCopyPlan): Pages {
    const bytes = plan.columns
        .map(({ name }) => `coalesce(octet_length(${quoteIdent(name)}), 0)`)
        .join(" + ");
    return pages(
        plan,
        `${bytes} AS "copy:bytes"`,
        (page) =>
            `SELECT count(*) AS "rows", min(${ROWID}) AS "first", max(${ROWID}) AS "last" ` +
            `FROM (SELECT ${ROWID}, sum("copy:bytes") OVER (ORDER BY ${ROWID}) - "copy:bytes" AS "copy:before" ` +
            `FROM (${page})) WHERE "copy:before" < ${MAX_BATCH_BYTES}`
    );
}

export function buildInsertSql(plan: TableCopyPlan): string {
    const table = quoteIdent(plan.table);
    const columns = columnList(plan);
    return (
        `INSERT INTO ${table} (${columns}) SELECT ${columns} ` +
        `FROM json_populate_recordset(NULL::${table}, $1::json)`
    );
}

// Code and names only: message, detail and where of a PostgreSQL error quote
// the values of rows.
export function describePgError(
    error: unknown,
    table: string,
    rowidRange: [bigint, bigint]
): string {
    const { code, column, constraint } = (error ?? {}) as Record<
        string,
        unknown
    >;
    const parts = [`code ${typeof code === "string" ? code : "unknown"}`];
    if (typeof column === "string") {
        parts.push(`column ${column}`);
    }
    if (typeof constraint === "string") {
        parts.push(`constraint ${constraint}`);
    }
    const [first, last] = rowidRange;
    return `copy of ${table} failed at rowids ${first} to ${last} (${parts.join(", ")})`;
}

// SQLite can hold text that is not UTF-8, and reading it as a string would
// replace those bytes with U+FFFD without a word. So the JSON leaves SQLite as
// bytes and is checked first.
function decode(json: Buffer): string {
    if (!isUtf8(json)) {
        throw Object.assign(new Error("text that is not UTF-8"), {
            code: "INVALID_UTF8"
        });
    }
    return json.toString("utf8");
}

// Returns the number of rows copied. A failed batch is rolled back, the
// batches before it stay.
export async function copyTable(
    db: Database,
    client: Client,
    plan: TableCopyPlan,
    batchSize: number,
    excluded: Set<bigint>
): Promise<number> {
    // LIMIT 0 would copy nothing and report success, a negative one has no limit
    if (!Number.isInteger(batchSize) || batchSize < 1) {
        throw new Error("the batch size must be a positive integer");
    }
    const prepare = ({ first, next }: Pages) => ({
        first: db.prepare(first).safeIntegers(),
        next: db.prepare(next).safeIntegers()
    });
    const size = prepare(buildSizeSql(plan));
    const select = prepare(buildSelectSql(plan));
    const insert = buildInsertSql(plan);
    const skip = { excluded: `[${[...excluded].join()}]` };

    await client.query("SET statement_timeout = 0");
    let copied = 0;
    let last: bigint | undefined;
    for (;;) {
        const page = last === undefined ? "first" : "next";
        const after = last === undefined ? [] : [last];
        const batch = size[page].get(...after, batchSize, skip) as {
            rows: bigint;
            first: bigint;
            last: bigint;
        };
        const rows = Number(batch.rows);
        if (rows === 0) {
            return copied;
        }
        try {
            const { json } = select[page].get(...after, rows, skip) as {
                json: Buffer;
            };
            const text = decode(json);
            await client.query("BEGIN");
            await client.query(insert, [text]);
            await client.query("COMMIT");
        } catch (error) {
            // the first error is the one to report, also if this fails
            await client.query("ROLLBACK").catch(() => {});
            // no cause: a caller might print it
            throw new Error(
                describePgError(error, plan.table, [batch.first, batch.last])
            );
        }
        copied += rows;
        last = batch.last;
    }
}
