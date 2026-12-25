import { test } from "node:test";
import assert from "node:assert/strict";
import { compareCatalogs } from "./compare";
import type { Catalog, ColumnMeta, Dialect, TableMeta } from "./types";

function column(
    dialect: Dialect,
    name: string,
    overrides: Partial<ColumnMeta> = {}
): ColumnMeta {
    return {
        name,
        type: dialect === "pg" ? "PgText" : "SQLiteText",
        notNull: false,
        hasDefault: false,
        autoIncrement: false,
        ...overrides
    };
}

function table(
    name: string,
    columns: ColumnMeta[],
    overrides: Partial<TableMeta> = {}
): TableMeta {
    return {
        name,
        columns,
        primaryKey: [],
        uniques: [],
        foreignKeys: [],
        ...overrides
    };
}

function catalog(...tables: TableMeta[]): Catalog {
    return new Map(tables.map((entry) => [entry.name, entry]));
}

const parent = {
    columns: ["parentId"],
    refTable: "parents",
    refColumns: ["id"]
};

test("reports nothing for equal catalogs", () => {
    const build = (dialect: Dialect) =>
        catalog(
            table("a", [column(dialect, "parentId")], {
                primaryKey: ["parentId"],
                foreignKeys: [parent]
            })
        );
    assert.deepEqual(compareCatalogs(build("pg"), build("sqlite")), []);
});

test("reports tables that exist on one side only", () => {
    assert.deepEqual(
        compareCatalogs(
            catalog(table("onlyPg", [])),
            catalog(table("onlySqlite", []))
        ),
        [
            { kind: "tableOnlyPg", table: "onlyPg" },
            { kind: "tableOnlySqlite", table: "onlySqlite" }
        ]
    );
});

test("reports columns and foreign keys that exist on one side only", () => {
    const pg = catalog(
        table("a", [column("pg", "extra")], {
            foreignKeys: [{ ...parent, columns: ["extra"] }]
        })
    );
    const sqlite = catalog(
        table("a", [column("sqlite", "parentId")], { foreignKeys: [parent] })
    );
    assert.deepEqual(compareCatalogs(pg, sqlite), [
        { kind: "columnOnlyPg", table: "a", column: "extra" },
        { kind: "columnOnlySqlite", table: "a", column: "parentId" },
        {
            kind: "foreignKeyOnlyPg",
            table: "a",
            column: "extra",
            detail: "references parents (id)"
        },
        {
            kind: "foreignKeyOnlySqlite",
            table: "a",
            column: "parentId",
            detail: "references parents (id)"
        }
    ]);
});

test("reports which side declares NOT NULL and autoincrement", () => {
    const pg = catalog(
        table("a", [
            column("pg", "required", { notNull: true }),
            column("pg", "id")
        ])
    );
    const sqlite = catalog(
        table("a", [
            column("sqlite", "required"),
            column("sqlite", "id", { autoIncrement: true })
        ])
    );
    assert.deepEqual(compareCatalogs(pg, sqlite), [
        {
            kind: "notNull",
            table: "a",
            column: "required",
            detail: "only in pg"
        },
        {
            kind: "autoIncrement",
            table: "a",
            column: "id",
            detail: "only in sqlite"
        }
    ]);
});

test("reports a differing primary key with both sides", () => {
    const pg = catalog(table("a", [], { primaryKey: ["x", "y"] }));
    const sqlite = catalog(table("a", []));
    assert.deepEqual(compareCatalogs(pg, sqlite), [
        { kind: "primaryKey", table: "a", detail: "pg (x, y), sqlite ()" }
    ]);
});

test("ignores the column order of a primary key", () => {
    assert.deepEqual(
        compareCatalogs(
            catalog(table("a", [], { primaryKey: ["x", "y"] })),
            catalog(table("a", [], { primaryKey: ["y", "x"] }))
        ),
        []
    );
});

test("reports an unknown pair with table and column", () => {
    assert.deepEqual(
        compareCatalogs(
            catalog(table("a", [column("pg", "at", { type: "PgTimestamp" })])),
            catalog(table("a", [column("sqlite", "at")]))
        ),
        [
            {
                kind: "typePair",
                table: "a",
                column: "at",
                detail: "pair PgTimestamp -> SQLiteText has no mapping"
            }
        ]
    );
});
