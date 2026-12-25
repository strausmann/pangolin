// What happens around the copy: empty the target before it, then move the
// sequences past the copied ids and refresh the planner statistics.
//
// No value of a row leaves this file in an error or a log line.
import type { Client } from "pg";
import { quoteIdent } from "./introspect";
import { JOURNAL, type TableCopyPlan } from "./preflight";

// The code only: a PostgreSQL message can quote values. No cause either, a
// caller might print it.
function failure(action: string, error: unknown): Error {
    const { code } = (error ?? {}) as { code?: unknown };
    return new Error(
        `${action} failed (code ${typeof code === "string" ? code : "unknown"})`
    );
}

// The value to hand to setval, after which the sequence continues above it.
// null leaves the sequence alone: there is nothing above its start to protect,
// and setval rejects values below 1.
export function sequenceValue(
    maxColumn: bigint | null,
    sqliteSeq: bigint | undefined
): bigint | null {
    let value = maxColumn ?? 0n;
    // SQLite's high water mark also covers rows that were deleted since
    if (sqliteSeq !== undefined && sqliteSeq > value) {
        value = sqliteSeq;
    }
    return value > 0n ? value : null;
}

// Tables outside the given ones that TRUNCATE ... CASCADE would empty with
// them, and that hold rows. The names come back quoted from regclass.
async function reachedWithRows(
    client: Client,
    tables: string[]
): Promise<string[]> {
    const reached = await client.query(
        `WITH RECURSIVE planned AS (
             SELECT to_regclass(name)::oid AS id FROM unnest($1::text[]) AS name
         ), reached AS (
             SELECT id FROM planned
             UNION
             SELECT c.conrelid FROM pg_constraint c
             JOIN reached r ON c.confrelid = r.id
             WHERE c.contype = 'f'
         )
         SELECT id::regclass::text AS name FROM reached
         WHERE id NOT IN (SELECT id FROM planned WHERE id IS NOT NULL)
         ORDER BY 1`,
        [tables]
    );
    const names: string[] = [];
    for (const { name } of reached.rows) {
        const result = await client.query(
            `SELECT EXISTS (SELECT 1 FROM ${name}) AS "found"`
        );
        if (result.rows[0].found) {
            names.push(name);
        }
    }
    return names;
}

// One statement, so that foreign keys between the tables do not matter. CASCADE
// is needed because an empty table that is not planned, a skipped log table for
// example, may reference a planned one.
export async function truncateTarget(
    client: Client,
    plans: TableCopyPlan[]
): Promise<void> {
    const tables = plans
        .filter(({ table }) => table !== JOURNAL)
        .map(({ table }) => quoteIdent(table));
    if (tables.length === 0) {
        return;
    }
    const others = await reachedWithRows(client, tables);
    if (others.length > 0) {
        throw new Error(
            `not emptying the target: ${others.join(", ")} holds rows, is not part of the copy ` +
                `and references a table that is`
        );
    }
    try {
        // RESTART IDENTITY: what an earlier attempt left in a sequence must not
        // show in this one
        await client.query(
            `TRUNCATE TABLE ${tables.join(", ")} RESTART IDENTITY CASCADE`
        );
    } catch (error) {
        throw failure("emptying the target", error);
    }
}

async function resetTable(
    client: Client,
    plan: TableCopyPlan,
    mark: bigint | undefined
): Promise<number> {
    const table = quoteIdent(plan.table);
    const sequences: { column: string; sequence: string }[] = [];
    for (const { name } of plan.columns) {
        // the first argument is parsed as SQL, the second one is not
        const result = await client.query(
            "SELECT pg_get_serial_sequence($1, $2) AS name",
            [table, name]
        );
        const sequence = result.rows[0].name;
        if (sequence !== null) {
            sequences.push({ column: name, sequence });
        }
    }
    // SQLite counts for the rowid alias, which the plan does not name. It is the
    // primary key if that is one column with a sequence. Otherwise every
    // sequence gets the mark: too high does no harm, too low hands out an id
    // again.
    const [key, ...rest] = plan.primaryKey;
    const alias =
        rest.length === 0 && sequences.some(({ column }) => column === key)
            ? key
            : undefined;

    let count = 0;
    for (const { column, sequence } of sequences) {
        try {
            // as text, so that a large value is not rounded on the way
            const result = await client.query(
                `SELECT max(${quoteIdent(column)})::text AS "max" FROM ${table}`
            );
            const max = result.rows[0].max;
            const value = sequenceValue(
                max === null ? null : BigInt(max),
                alias === undefined || alias === column ? mark : undefined
            );
            if (value !== null) {
                await client.query(
                    "SELECT setval($1::regclass, $2::bigint, true)",
                    [sequence, value.toString()]
                );
                count++;
            }
        } catch (error) {
            throw failure(
                `reset of the sequence of ${plan.table}.${column}`,
                error
            );
        }
    }
    return count;
}

// sqliteSequences is what readSqliteSequences returns, keyed by table. Returns
// the number of sequences that were set.
export async function resetSequences(
    client: Client,
    plans: TableCopyPlan[],
    sqliteSequences: Map<string, bigint>
): Promise<number> {
    let count = 0;
    for (const plan of plans) {
        count += await resetTable(
            client,
            plan,
            sqliteSequences.get(plan.table)
        );
    }
    return count;
}

// The current database only. No VACUUM: freshly copied tables hold no dead rows.
export async function analyzeTarget(client: Client): Promise<void> {
    try {
        await client.query("ANALYZE");
    } catch (error) {
        throw failure("ANALYZE", error);
    }
}
