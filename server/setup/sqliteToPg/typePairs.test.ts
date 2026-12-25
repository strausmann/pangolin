import { test } from "node:test";
import assert from "node:assert/strict";
import { columnKinds, resolveKind } from "./typePairs";
import type { Catalog } from "./types";

test("maps boolean to bool", () => {
    assert.equal(resolveKind("PgBoolean", "SQLiteBoolean"), "bool");
});

test("maps every registered pair", () => {
    const pairs = [
        ["PgVarchar", "SQLiteText", "text"],
        ["PgText", "SQLiteText", "text"],
        ["PgInteger", "SQLiteInteger", "int4"],
        ["PgSerial", "SQLiteInteger", "int4"],
        ["PgBigInt53", "SQLiteInteger", "int8"],
        ["PgBigSerial53", "SQLiteInteger", "int8"],
        ["PgBoolean", "SQLiteBoolean", "bool"],
        ["PgReal", "SQLiteReal", "real"],
        ["PgReal", "SQLiteInteger", "real"]
    ];
    for (const [pgType, sqliteType, kind] of pairs) {
        assert.equal(resolveKind(pgType, sqliteType), kind);
    }
});

test("returns undefined for an unknown pair", () => {
    assert.equal(resolveKind("PgTimestamp", "SQLiteText"), undefined);
});

function catalog(table: string, columns: [string, string][]): Catalog {
    return new Map([
        [
            table,
            {
                name: table,
                columns: columns.map(([name, type]) => ({
                    name,
                    type,
                    notNull: false,
                    hasDefault: false,
                    autoIncrement: false
                })),
                primaryKey: [],
                uniques: [],
                foreignKeys: []
            }
        ]
    ]);
}

test("keys column kinds by table and column, shared and known columns only", () => {
    const pg = catalog("a", [
        ["flag", "PgBoolean"],
        ["at", "PgTimestamp"],
        ["pgOnly", "PgText"]
    ]);
    const sqlite = catalog("a", [
        ["flag", "SQLiteBoolean"],
        ["at", "SQLiteText"]
    ]);
    assert.deepEqual([...columnKinds(pg, sqlite)], [["a.flag", "bool"]]);
});
