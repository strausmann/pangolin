// Reads table metadata from the Drizzle schema objects. The schema modules are
// imported directly: @server/db would pick one dialect and open a database.
import { getTableName, is, SQL } from "drizzle-orm";
import * as pgCore from "drizzle-orm/pg-core";
import * as sqliteCore from "drizzle-orm/sqlite-core";
import * as pgSchema from "../../db/pg/schema/schema";
import * as pgPrivateSchema from "../../db/pg/schema/privateSchema";
import * as sqliteSchema from "../../db/sqlite/schema/schema";
import * as sqlitePrivateSchema from "../../db/sqlite/schema/privateSchema";
import type { Catalog, Dialect, TableMeta, UniqueMeta } from "./types";

type TableConfig =
    | ReturnType<typeof pgCore.getTableConfig>
    | ReturnType<typeof sqliteCore.getTableConfig>;

const predicateDialect = new sqliteCore.SQLiteSyncDialect();

function tableConfigs(dialect: Dialect): TableConfig[] {
    if (dialect === "pg") {
        return Object.values({ ...pgSchema, ...pgPrivateSchema })
            .filter((value) => is(value, pgCore.PgTable))
            .map((table) => pgCore.getTableConfig(table as pgCore.PgTable));
    }
    return Object.values({ ...sqliteSchema, ...sqlitePrivateSchema })
        .filter((value) => is(value, sqliteCore.SQLiteTable))
        .map((table) =>
            sqliteCore.getTableConfig(table as sqliteCore.SQLiteTable)
        );
}

function columnName(table: string, column: unknown): string {
    const name = (column as { name?: unknown }).name;
    if (is(column, SQL) || typeof name !== "string") {
        throw new Error(`unsupported unique index expression on ${table}`);
    }
    return name;
}

// The predicate is written as SQLite text for both dialects, because it is
// only ever evaluated against the SQLite source.
function predicate(where: SQL): string {
    return predicateDialect.sqlToQuery(where.inlineParams()).sql;
}

function uniques(config: TableConfig): UniqueMeta[] {
    const fromColumns = config.columns
        .filter((column) => column.isUnique)
        .map((column) => ({ columns: [column.name] }));
    const fromConstraints = config.uniqueConstraints.map((constraint) => ({
        columns: constraint.columns.map((column) => column.name)
    }));
    const fromIndexes = config.indexes
        .filter((index) => index.config.unique)
        .map(({ config: { columns, where } }) => ({
            columns: columns.map((column) => columnName(config.name, column)),
            ...(where && { where: predicate(where) })
        }));
    return [...fromColumns, ...fromConstraints, ...fromIndexes];
}

function primaryKey(config: TableConfig): string[] {
    const composite = config.primaryKeys[0];
    const columns = composite
        ? composite.columns
        : config.columns.filter((column) => column.primary);
    return columns.map((column) => column.name);
}

function tableMeta(config: TableConfig): TableMeta {
    return {
        name: config.name,
        columns: config.columns.map((column) => {
            const { length, autoIncrement } = column as {
                length?: number;
                autoIncrement?: boolean;
            };
            return {
                name: column.name,
                type: column.columnType,
                notNull: column.notNull,
                hasDefault: column.hasDefault,
                // Only SQLite columns carry a flag, PostgreSQL says it by type.
                autoIncrement:
                    autoIncrement ?? column.columnType.includes("Serial"),
                ...(length !== undefined && { maxLength: length })
            };
        }),
        primaryKey: primaryKey(config),
        uniques: uniques(config),
        foreignKeys: config.foreignKeys.map((foreignKey) => {
            const reference = foreignKey.reference();
            return {
                columns: reference.columns.map((column) => column.name),
                refTable: getTableName(reference.foreignTable),
                refColumns: reference.foreignColumns.map(
                    (column) => column.name
                )
            };
        })
    };
}

export function loadDrizzleCatalog(dialect: Dialect): Catalog {
    return new Map(
        tableConfigs(dialect).map((config) => [config.name, tableMeta(config)])
    );
}
