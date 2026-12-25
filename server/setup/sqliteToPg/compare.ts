import { resolveKind } from "./typePairs";
import type {
    Catalog,
    Dialect,
    Difference,
    ForeignKeyMeta,
    TableMeta
} from "./types";

// For a boolean property that exactly one of the two sides has.
function onlyIn(pgHasIt: boolean): string {
    return `only in ${pgHasIt ? "pg" : "sqlite"}`;
}

function compareColumns(pg: TableMeta, sqlite: TableMeta): Difference[] {
    const table = pg.name;
    const differences: Difference[] = [];
    const others = new Map(
        sqlite.columns.map((column) => [column.name, column])
    );
    for (const column of pg.columns) {
        const other = others.get(column.name);
        others.delete(column.name);
        if (!other) {
            differences.push({
                kind: "columnOnlyPg",
                table,
                column: column.name
            });
            continue;
        }
        if (column.notNull !== other.notNull) {
            differences.push({
                kind: "notNull",
                table,
                column: column.name,
                detail: onlyIn(column.notNull)
            });
        }
        if (column.autoIncrement !== other.autoIncrement) {
            differences.push({
                kind: "autoIncrement",
                table,
                column: column.name,
                detail: onlyIn(column.autoIncrement)
            });
        }
        if (!resolveKind(column.type, other.type)) {
            differences.push({
                kind: "typePair",
                table,
                column: column.name,
                detail: `pair ${column.type} -> ${other.type} has no mapping`
            });
        }
    }
    for (const column of others.keys()) {
        differences.push({ kind: "columnOnlySqlite", table, column });
    }
    return differences;
}

function comparePrimaryKeys(pg: TableMeta, sqlite: TableMeta): Difference[] {
    const sorted = (table: TableMeta) => [...table.primaryKey].sort().join();
    if (sorted(pg) === sorted(sqlite)) {
        return [];
    }
    const list = (table: TableMeta) => `(${table.primaryKey.join(", ")})`;
    return [
        {
            kind: "primaryKey",
            table: pg.name,
            detail: `pg ${list(pg)}, sqlite ${list(sqlite)}`
        }
    ];
}

function missingForeignKeys(
    side: Dialect,
    table: TableMeta,
    other: TableMeta
): Difference[] {
    const signature = (key: ForeignKeyMeta) =>
        JSON.stringify([key.columns, key.refTable, key.refColumns]);
    const known = new Set(other.foreignKeys.map(signature));
    return table.foreignKeys
        .filter((key) => !known.has(signature(key)))
        .map((key) => ({
            kind: side === "pg" ? "foreignKeyOnlyPg" : "foreignKeyOnlySqlite",
            table: table.name,
            column: key.columns.join(", "),
            detail: `references ${key.refTable} (${key.refColumns.join(", ")})`
        }));
}

export function compareCatalogs(pg: Catalog, sqlite: Catalog): Difference[] {
    const differences: Difference[] = [];
    for (const table of pg.values()) {
        const other = sqlite.get(table.name);
        if (!other) {
            differences.push({ kind: "tableOnlyPg", table: table.name });
            continue;
        }
        differences.push(
            ...compareColumns(table, other),
            ...comparePrimaryKeys(table, other),
            ...missingForeignKeys("pg", table, other),
            ...missingForeignKeys("sqlite", other, table)
        );
    }
    for (const name of sqlite.keys()) {
        if (!pg.has(name)) {
            differences.push({ kind: "tableOnlySqlite", table: name });
        }
    }
    return differences;
}
