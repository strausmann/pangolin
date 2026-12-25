import { test } from "node:test";
import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import type { Client } from "pg";
import {
    checkHotJournal,
    checkIntegrity,
    checkJournalMode,
    checkSchema,
    checkSourceVersion,
    checkTargetEmpty,
    checkTargetJournal,
    checkWithoutRowid,
    planCopy,
    type Finding
} from "./preflight";
import {
    ERROR_CODES,
    type Catalog,
    type ColumnKind,
    type ColumnMeta,
    type TableMeta
} from "./types";

function column(
    name: string,
    type: string,
    overrides: Partial<ColumnMeta> = {}
): ColumnMeta {
    return {
        name,
        type,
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

// Catalogs as Drizzle describes them ("expected") and as a database does.
const drizzlePg = (name: string, ...columns: string[]) =>
    table(
        name,
        columns.map((entry) => column(entry, "PgText"))
    );
const drizzleSqlite = (name: string, ...columns: string[]) =>
    table(
        name,
        columns.map((entry) => column(entry, "SQLiteText"))
    );
const live = (name: string, ...columns: string[]) =>
    table(
        name,
        columns.map((entry) => column(entry, "text"))
    );

function codes(findings: Finding[]) {
    return findings.map(({ code, severity, table, column }) => ({
        code,
        severity,
        table,
        ...(column !== undefined && { column })
    }));
}

type PlanInput = Parameters<typeof planCopy>[0];

// Every shared column is "text", every table and column is empty by default.
function input(
    overrides: Partial<PlanInput> & Pick<PlanInput, "pgLive" | "sqliteLive">
): PlanInput {
    const kinds = new Map<string, ColumnKind>();
    const rowCounts = new Map<string, number>();
    const nonNullCounts = new Map<string, number>();
    for (const entry of overrides.sqliteLive.values()) {
        rowCounts.set(entry.name, 0);
        for (const { name } of entry.columns) {
            nonNullCounts.set(`${entry.name}.${name}`, 0);
        }
    }
    for (const entry of overrides.pgLive.values()) {
        for (const { name } of entry.columns) {
            kinds.set(`${entry.name}.${name}`, "text");
        }
    }
    return {
        pgExpected: overrides.pgLive,
        kinds,
        rowCounts,
        nonNullCounts,
        skipTables: [],
        acceptLoss: [],
        ...overrides
    };
}

test("missing source column is an error", () => {
    const findings = checkSchema(
        catalog(drizzleSqlite("a", "id", "name")),
        catalog(live("a", "id")),
        "sqlite"
    );
    assert.deepEqual(codes(findings), [
        {
            code: "MISSING_COLUMN",
            severity: "error",
            table: "a",
            column: "name"
        }
    ]);
});

test("missing target column is an error", () => {
    const findings = checkSchema(
        catalog(drizzlePg("a", "id", "name"), drizzlePg("b", "id")),
        catalog(live("a", "id")),
        "pg"
    );
    assert.deepEqual(codes(findings), [
        {
            code: "MISSING_COLUMN",
            severity: "error",
            table: "a",
            column: "name"
        },
        { code: "MISSING_TABLE", severity: "error", table: "b" }
    ]);
});

test("extra live tables and columns are warnings", () => {
    const findings = checkSchema(
        catalog(drizzleSqlite("a", "id")),
        catalog(live("a", "id", "old"), live("legacy", "id")),
        "sqlite"
    );
    assert.deepEqual(codes(findings), [
        {
            code: "EXTRA_COLUMN",
            severity: "warning",
            table: "a",
            column: "old"
        },
        { code: "EXTRA_TABLE", severity: "warning", table: "legacy" }
    ]);
});

test("the journal and sqlite bookkeeping tables are never compared", () => {
    const names = [
        "versionMigrations",
        "sqlite_sequence",
        "sqlite_stat1",
        "__drizzle_migrations"
    ];
    const findings = checkSchema(
        catalog(drizzleSqlite("versionMigrations", "version")),
        catalog(...names.map((name) => live(name, "x"))),
        "sqlite"
    );
    assert.deepEqual(findings, []);
});

test("differing pg column type is TYPE_MISMATCH", () => {
    const findings = checkSchema(
        catalog(
            table("a", [
                column("id", "PgSerial"),
                column("big", "PgBigInt53"),
                column("name", "PgVarchar", { maxLength: 10 }),
                column("short", "PgVarchar", { maxLength: 10 })
            ])
        ),
        catalog(
            table("a", [
                column("id", "integer"),
                column("big", "integer"),
                column("name", "character varying", { maxLength: 10 }),
                column("short", "character varying", { maxLength: 5 })
            ])
        ),
        "pg"
    );
    assert.deepEqual(codes(findings), [
        { code: "TYPE_MISMATCH", severity: "error", table: "a", column: "big" },
        {
            code: "TYPE_MISMATCH",
            severity: "error",
            table: "a",
            column: "short"
        }
    ]);
});

test("differing sqlite affinity is a warning", () => {
    const findings = checkSchema(
        catalog(
            table("a", [
                column("flag", "SQLiteBoolean"),
                column("name", "SQLiteText"),
                column("count", "SQLiteInteger")
            ])
        ),
        catalog(
            table("a", [
                column("flag", "integer"),
                column("name", "varchar(20)"),
                column("count", "text")
            ])
        ),
        "sqlite"
    );
    assert.deepEqual(codes(findings), [
        {
            code: "TYPE_MISMATCH",
            severity: "warning",
            table: "a",
            column: "count"
        }
    ]);
});

test("an unknown drizzle column class is not compared silently", () => {
    assert.throws(
        () =>
            checkSchema(
                catalog(table("a", [column("id", "PgUuid")])),
                catalog(live("a", "id")),
                "pg"
            ),
        /a\.id: no database type for PgUuid/
    );
});

test("nullability and primary key deviations are errors in pg only", () => {
    const run = (dialect: "pg" | "sqlite") => {
        const type = dialect === "pg" ? "PgText" : "SQLiteText";
        return codes(
            checkSchema(
                catalog(
                    table("a", [column("id", type, { notNull: true })], {
                        primaryKey: ["id"]
                    })
                ),
                catalog(live("a", "id")),
                dialect
            )
        );
    };
    for (const [dialect, severity] of [
        ["pg", "error"],
        ["sqlite", "warning"]
    ] as const) {
        assert.deepEqual(run(dialect), [
            {
                code: "NOT_NULL_MISMATCH",
                severity,
                table: "a",
                column: "id"
            },
            { code: "PRIMARY_KEY_MISMATCH", severity, table: "a" }
        ]);
    }
});

const uniqueColumns = ["x", "y", "z"];

function pgUniques(
    expected: TableMeta["uniques"],
    actual: TableMeta["uniques"]
) {
    const expectedTable = drizzlePg("a", ...uniqueColumns);
    const liveTable = live("a", ...uniqueColumns);
    return codes(
        checkSchema(
            catalog({ ...expectedTable, uniques: expected }),
            catalog({ ...liveTable, uniques: actual }),
            "pg"
        )
    );
}

test("uniques match by column list and by being partial", () => {
    assert.deepEqual(
        pgUniques(
            [{ columns: ["x", "y"] }, { columns: ["z"], where: `"a"."x" = 1` }],
            [{ columns: ["y", "x"] }, { columns: ["z"], where: "(x = 1)" }]
        ),
        []
    );
});

test("a live unique nobody expects is UNEXPECTED_UNIQUE", () => {
    assert.deepEqual(pgUniques([], [{ columns: ["x"] }]), [
        { code: "UNEXPECTED_UNIQUE", severity: "error", table: "a" }
    ]);
});

test("a full live unique does not match an expected partial one", () => {
    assert.deepEqual(
        pgUniques(
            [{ columns: ["x"], where: `"a"."y" = 1` }],
            [{ columns: ["x"] }]
        ),
        [
            { code: "UNEXPECTED_UNIQUE", severity: "error", table: "a" },
            { code: "MISSING_UNIQUE", severity: "warning", table: "a" }
        ]
    );
});

test("an expected unique missing live is a warning", () => {
    assert.deepEqual(pgUniques([{ columns: ["x"] }], []), [
        { code: "MISSING_UNIQUE", severity: "warning", table: "a" }
    ]);
});

test("copy plan contains only the column intersection", () => {
    const pg = table(
        "a",
        [
            column("id", "integer", { notNull: true }),
            column("name", "character varying", { maxLength: 8 }),
            column("pgOnly", "text")
        ],
        { primaryKey: ["id"] }
    );
    const { plans, findings } = planCopy(
        input({
            pgLive: catalog(pg, live("pgOnlyTable", "id")),
            sqliteLive: catalog(live("a", "id", "name", "sqliteOnly"))
        })
    );
    assert.deepEqual(plans, [
        {
            table: "a",
            columns: [
                { name: "id", kind: "text", notNull: true },
                { name: "name", kind: "text", notNull: false, maxLength: 8 }
            ],
            primaryKey: ["id"],
            uniques: [],
            foreignKeys: []
        }
    ]);
    assert.deepEqual(codes(findings), [
        {
            code: "SOURCE_ONLY_COLUMN",
            severity: "warning",
            table: "a",
            column: "sqliteOnly"
        }
    ]);
});

test("copy plan takes uniques from the drizzle catalog", () => {
    const where = `"a"."kind" = 'user'`;
    const expected = {
        ...drizzlePg("a", "id", "kind", "pgOnly"),
        uniques: [{ columns: ["id"], where }, { columns: ["pgOnly"] }]
    };
    const pg = {
        ...live("a", "id", "kind", "pgOnly"),
        uniques: [{ columns: ["id"], where: "((kind)::text = 'user'::text)" }]
    };
    const { plans } = planCopy(
        input({
            pgExpected: catalog(expected),
            pgLive: catalog(pg),
            sqliteLive: catalog(live("a", "id", "kind"))
        })
    );
    // the unique over a column that is not copied cannot be checked
    assert.deepEqual(plans[0].uniques, [{ columns: ["id"], where }]);
});

test("copy plan lists parents before children", () => {
    const child = {
        ...live("a", "parentId"),
        foreignKeys: [
            { columns: ["parentId"], refTable: "z", refColumns: ["id"] }
        ]
    };
    const { plans } = planCopy(
        input({
            pgLive: catalog(child, live("z", "id")),
            sqliteLive: catalog(live("a", "parentId"), live("z", "id"))
        })
    );
    assert.deepEqual(
        plans.map((plan) => plan.table),
        ["z", "a"]
    );
    assert.deepEqual(plans[1].foreignKeys, child.foreignKeys);
});

test("copy plan never contains versionMigrations", () => {
    const tables = () =>
        catalog(
            live("versionMigrations", "version"),
            live("__drizzle_migrations", "id"),
            live("a", "id")
        );
    const { plans, findings } = planCopy(
        input({ pgLive: tables(), sqliteLive: tables() })
    );
    assert.deepEqual(
        plans.map((plan) => plan.table),
        ["a"]
    );
    assert.deepEqual(findings, []);
});

const extraColumn = (rows: number, acceptLoss: string[] = []) =>
    planCopy(
        input({
            pgLive: catalog(live("a", "id")),
            sqliteLive: catalog(live("a", "id", "old")),
            rowCounts: new Map([["a", 5]]),
            nonNullCounts: new Map([
                ["a.id", 5],
                ["a.old", rows]
            ]),
            acceptLoss
        })
    ).findings;

test("extra source column without data is a warning", () => {
    assert.deepEqual(codes(extraColumn(0)), [
        {
            code: "SOURCE_ONLY_COLUMN",
            severity: "warning",
            table: "a",
            column: "old"
        }
    ]);
});

test("extra source column with data is DATA_LOSS", () => {
    const findings = extraColumn(3);
    assert.deepEqual(codes(findings), [
        { code: "DATA_LOSS", severity: "error", table: "a", column: "old" }
    ]);
    assert.equal(findings[0].count, 3);
});

test("accept-loss by table.column downgrades DATA_LOSS to a warning", () => {
    assert.deepEqual(codes(extraColumn(3, ["a.old"])), [
        { code: "DATA_LOSS", severity: "warning", table: "a", column: "old" }
    ]);
    assert.equal(extraColumn(3, ["a.other"])[0].severity, "error");
});

test("accept-loss by table covers a source-only table", () => {
    const run = (rows: number, acceptLoss: string[]) =>
        codes(
            planCopy(
                input({
                    pgLive: catalog(),
                    sqliteLive: catalog(live("legacy", "id")),
                    rowCounts: new Map([["legacy", rows]]),
                    acceptLoss
                })
            ).findings
        );
    assert.deepEqual(run(2, []), [
        { code: "DATA_LOSS", severity: "error", table: "legacy" }
    ]);
    assert.deepEqual(run(2, ["legacy"]), [
        { code: "DATA_LOSS", severity: "warning", table: "legacy" }
    ]);
    assert.deepEqual(run(0, []), [
        { code: "SOURCE_ONLY_TABLE", severity: "warning", table: "legacy" }
    ]);
});

const skipParent = (references: number, skipTables: string[]) => {
    const child = {
        ...live("child", "parentId"),
        foreignKeys: [
            { columns: ["parentId"], refTable: "parent", refColumns: ["id"] }
        ]
    };
    return planCopy(
        input({
            pgLive: catalog(child, live("parent", "id")),
            sqliteLive: catalog(
                live("child", "parentId"),
                live("parent", "id")
            ),
            rowCounts: new Map([
                ["child", 4],
                ["parent", 4]
            ]),
            nonNullCounts: new Map([["child.parentId", references]]),
            skipTables
        })
    );
};

test("skipping a table referenced by non-null child rows is SKIPPED_PARENT", () => {
    const { plans, findings } = skipParent(2, ["parent"]);
    assert.deepEqual(codes(findings), [
        { code: "SKIPPED_LOG", severity: "warning", table: "parent" },
        {
            code: "SKIPPED_PARENT",
            severity: "error",
            table: "child",
            column: "parentId"
        }
    ]);
    assert.equal(findings[1].count, 2);
    assert.deepEqual(
        plans.map((plan) => plan.table),
        ["child"]
    );
});

test("skipping a parent without references or with its child is fine", () => {
    assert.deepEqual(codes(skipParent(0, ["parent"]).findings), [
        { code: "SKIPPED_LOG", severity: "warning", table: "parent" }
    ]);
    assert.deepEqual(
        skipParent(2, ["parent", "child"]).findings.map(({ code }) => code),
        ["SKIPPED_LOG", "SKIPPED_LOG"]
    );
});

test("a missing count or column kind stops the plan", () => {
    const tables = {
        pgLive: catalog(live("a", "id")),
        sqliteLive: catalog(live("a", "id", "old"))
    };
    assert.throws(
        () => planCopy(input({ ...tables, nonNullCounts: new Map() })),
        /no count for a\.old/
    );
    assert.throws(
        () =>
            planCopy(
                input({
                    pgLive: catalog(),
                    sqliteLive: tables.sqliteLive,
                    rowCounts: new Map()
                })
            ),
        /no count for a/
    );
    assert.throws(
        () => planCopy(input({ ...tables, kinds: new Map() })),
        /no column kind for a\.id/
    );
});

// Answers every statement and pragma with the given rows.
function source(rows: unknown[] | Error): Database {
    const answer = () => {
        if (rows instanceof Error) {
            throw rows;
        }
        return rows;
    };
    return {
        pragma: answer,
        prepare: () => ({ all: answer })
    } as unknown as Database;
}

test("wal journal mode is SOURCE_WAL", () => {
    const mode = (value: string) =>
        codes(checkJournalMode(source([{ journal_mode: value }])));
    assert.deepEqual(mode("wal"), [
        { code: "SOURCE_WAL", severity: "error", table: "" }
    ]);
    assert.deepEqual(mode("delete"), []);
});

test("non empty wal file is SOURCE_HOT_JOURNAL", () => {
    const check = (sizes: Record<string, number>) =>
        codes(checkHotJournal("/data/db.sqlite", (path) => sizes[path]));
    const hot = [{ code: "SOURCE_HOT_JOURNAL", severity: "error", table: "" }];
    assert.deepEqual(check({ "/data/db.sqlite-wal": 1 }), hot);
    assert.deepEqual(check({ "/data/db.sqlite-journal": 512 }), hot);
    assert.deepEqual(check({ "/data/db.sqlite-wal": 0 }), []);
    assert.deepEqual(check({}), []);
});

test("integrity problems are counted but never quoted", () => {
    const check = (rows: unknown[] | Error) => checkIntegrity(source(rows));
    assert.deepEqual(check([{ integrity_check: "ok" }]), []);
    const findings = check([
        { integrity_check: "SECRET1" },
        { integrity_check: "SECRET2" }
    ]);
    assert.deepEqual(codes(findings), [
        { code: "SOURCE_INTEGRITY", severity: "error", table: "" }
    ]);
    assert.equal(findings[0].count, 2);
    assert.doesNotMatch(findings[0].message, /SECRET/);

    const corrupt = Object.assign(new Error("SECRET3"), {
        code: "SQLITE_CORRUPT"
    });
    assert.equal(check(corrupt)[0].code, "SOURCE_INTEGRITY");
    assert.doesNotMatch(check(corrupt)[0].message, /SECRET/);
    assert.throws(() => check(new Error("disk I/O error")), /disk I\/O/);
});

test("a copied table without rowid is SOURCE_WITHOUT_ROWID", () => {
    const db = source([{ name: "a" }, { name: "other" }]);
    assert.deepEqual(codes(checkWithoutRowid(db, ["a", "b"])), [
        { code: "SOURCE_WITHOUT_ROWID", severity: "error", table: "a" }
    ]);
});

test("a source journal newer than the tool is a warning", () => {
    const check = (...versions: string[]) =>
        codes(
            checkSourceVersion(
                source(versions.map((version) => ({ version }))),
                "1.28.3"
            )
        );
    assert.deepEqual(check("1.9.0", "1.28.3"), []);
    assert.deepEqual(check("1.29.0", "1.2.0"), [
        {
            code: "SOURCE_NEWER",
            severity: "warning",
            table: "versionMigrations"
        }
    ]);
});

function target(...results: unknown[][]): Client {
    return {
        query: async () => ({ rows: results.shift() })
    } as unknown as Client;
}

test("a target without its migration journal is TARGET_NO_JOURNAL", async () => {
    const missing = [
        {
            code: "TARGET_NO_JOURNAL",
            severity: "error",
            table: "versionMigrations"
        }
    ];
    assert.deepEqual(
        codes(await checkTargetJournal(target([{ found: false }]))),
        missing
    );
    assert.deepEqual(
        codes(
            await checkTargetJournal(
                target([{ found: true }], [{ found: false }])
            )
        ),
        missing
    );
    assert.deepEqual(
        await checkTargetJournal(target([{ found: true }], [{ found: true }])),
        []
    );
});

test("target rows are TARGET_NOT_EMPTY unless they get truncated", () => {
    const counts = new Map([
        ["versionMigrations", 1],
        ["a", 3],
        ["b", 0]
    ]);
    const findings = checkTargetEmpty(counts, false);
    assert.deepEqual(codes(findings), [
        { code: "TARGET_NOT_EMPTY", severity: "error", table: "a" }
    ]);
    assert.equal(findings[0].count, 3);
    assert.equal(checkTargetEmpty(counts, true)[0].severity, "warning");
});

test("ERROR_CODES holds the codes of the whole tool once", () => {
    assert.equal(new Set(ERROR_CODES).size, ERROR_CODES.length);
    for (const code of [
        "BAD_BOOLEAN",
        "BAD_INT4",
        "BAD_INT8",
        "BAD_REAL",
        "BAD_TEXT",
        "NUL_CHARACTER",
        "TOO_LONG",
        "NULL_IN_NOT_NULL",
        "DUPLICATE_KEY",
        "ORPHAN",
        "SOURCE_FOREIGN_KEY",
        "UNEXPECTED_UNIQUE"
    ]) {
        assert.ok((ERROR_CODES as readonly string[]).includes(code), code);
    }
});
