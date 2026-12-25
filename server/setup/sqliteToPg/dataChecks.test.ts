import { test } from "node:test";
import assert from "node:assert/strict";
import type { Database } from "better-sqlite3";
import {
    buildDataChecks,
    rowidLists,
    runDataChecks,
    tableChecks,
    type DataCheck
} from "./dataChecks";
import type { TableCopyPlan } from "./preflight";
import type { ColumnKind } from "./types";

type Column = TableCopyPlan["columns"][number];

function column(
    name: string,
    kind: ColumnKind,
    extra: Partial<Column> = {}
): Column {
    return { name, kind, notNull: false, ...extra };
}

function plan(
    table: string,
    columns: Column[],
    extra: Partial<TableCopyPlan> = {}
): TableCopyPlan {
    return {
        table,
        columns,
        primaryKey: [],
        uniques: [],
        foreignKeys: [],
        ...extra
    };
}

function only(checks: DataCheck[], code: string): DataCheck {
    const found = checks.filter((check) => check.code === code);
    assert.equal(found.length, 1, `${code}: ${found.length} checks`);
    return found[0];
}

function valueCheck(code: string, entry: Column): DataCheck {
    const check = only(buildDataChecks([plan("t", [entry])]), code);
    assert.equal(check.table, "t");
    assert.equal(check.column, entry.name);
    assert.match(check.sql, /^SELECT count\(\*\) AS n FROM "t" WHERE /);
    return check;
}

function hasText(sql: string, part: string): void {
    assert.ok(sql.includes(part), `${part} is not part of: ${sql}`);
}

test("BAD_BOOLEAN accepts only the integers 0 and 1", () => {
    const { sql } = valueCheck("BAD_BOOLEAN", column("c", "bool"));
    hasText(sql, `typeof("t"."c") NOT IN ('null', 'integer')`);
    hasText(sql, `"t"."c" NOT IN (0, 1)`);
});

test("BAD_INT4 checks the storage class and both bounds", () => {
    const { sql } = valueCheck("BAD_INT4", column("c", "int4"));
    hasText(sql, `typeof("t"."c") NOT IN ('null', 'integer')`);
    hasText(sql, `"t"."c" NOT BETWEEN -2147483648 AND 2147483647`);
});

test("BAD_INT8 checks the storage class", () => {
    const { sql } = valueCheck("BAD_INT8", column("c", "int8"));
    hasText(sql, `typeof("t"."c") NOT IN ('null', 'integer')`);
});

test("BAD_REAL accepts integers and reals", () => {
    const { sql } = valueCheck("BAD_REAL", column("c", "real"));
    hasText(sql, `typeof("t"."c") NOT IN ('null', 'integer', 'real')`);
});

test("BAD_REAL covers overflow and underflow of a PostgreSQL real", () => {
    const { sql } = valueCheck("BAD_REAL", column("c", "real"));
    hasText(sql, `"t"."c" >= 3.402823567797335e+38`);
    hasText(sql, `"t"."c" <= -3.402823567797335e+38`);
    // zero is fine, anything else that close to it rounds to zero
    hasText(
        sql,
        `("t"."c" <> 0 AND "t"."c" > -7.006492321624085e-46 AND "t"."c" < 7.006492321624085e-46)`
    );
    // abs() would fail on the smallest integer
    assert.doesNotMatch(sql, /abs\(/);
});

test("BAD_TEXT looks for blobs", () => {
    const { sql } = valueCheck("BAD_TEXT", column("c", "text"));
    hasText(sql, `typeof("t"."c") = 'blob'`);
});

test("NUL_CHARACTER looks for a zero byte in text", () => {
    const { sql } = valueCheck("NUL_CHARACTER", column("c", "text"));
    hasText(sql, `instr("t"."c", char(0)) > 0`);
});

test("TOO_LONG compares with the maximum length", () => {
    const { sql } = valueCheck(
        "TOO_LONG",
        column("c", "text", { maxLength: 17 })
    );
    hasText(sql, `length("t"."c") > 17`);
    const unbounded = buildDataChecks([plan("t", [column("c", "text")])]);
    assert.ok(!unbounded.some((check) => check.code === "TOO_LONG"));
});

test("NULL_IN_NOT_NULL covers only NOT NULL columns", () => {
    const { sql } = valueCheck(
        "NULL_IN_NOT_NULL",
        column("c", "text", { notNull: true })
    );
    hasText(sql, `"t"."c" IS NULL`);
    const nullable = buildDataChecks([plan("t", [column("c", "text")])]);
    assert.ok(!nullable.some((check) => check.code === "NULL_IN_NOT_NULL"));
});

test("no boolean check for text columns", () => {
    const codes = buildDataChecks([plan("t", [column("c", "text")])]).map(
        (check) => check.code
    );
    assert.deepEqual(codes, [
        "BAD_TEXT",
        "NUL_CHARACTER",
        "SOURCE_FOREIGN_KEY"
    ]);
});

test("DUPLICATE_KEY groups the primary key and every unique", () => {
    const checks = buildDataChecks([
        plan("t", [column("a", "text"), column("b", "int4")], {
            primaryKey: ["a"],
            uniques: [{ columns: ["a", "b"] }]
        })
    ]).filter((check) => check.code === "DUPLICATE_KEY");
    assert.deepEqual(
        checks.map((check) => check.column),
        ["a", "a, b"]
    );
    hasText(checks[1].sql, `"t"."a" IS NOT NULL AND "t"."b" IS NOT NULL`);
    hasText(checks[1].sql, `GROUP BY "t"."a" COLLATE BINARY, "t"."b" COLLATE`);
    hasText(checks[1].sql, "HAVING count(*) > 1");
    hasText(checks[1].sql, `sum("size" - 1)`);
});

test("no duplicate or orphan check without a key", () => {
    const codes = buildDataChecks([plan("t", [column("a", "int8")])]).map(
        (check) => check.code
    );
    assert.deepEqual(codes, ["BAD_INT8", "SOURCE_FOREIGN_KEY"]);
});

test("partial unique check restricts rows to the predicate", () => {
    const where = `"virtualApiKeys"."kind" = 'user'`;
    const check = only(
        buildDataChecks([
            plan(
                "virtualApiKeys",
                [column("userId", "text"), column("kind", "text")],
                { uniques: [{ columns: ["userId"], where }] }
            )
        ]),
        "DUPLICATE_KEY"
    );
    hasText(check.sql, `AND (${where}) GROUP BY`);
});

const family = [
    plan(
        "parent",
        [column("a", "int4"), column("b", "text")],
        // no key of its own, so only the child is checked
        {}
    ),
    plan("child", [column("x", "int4"), column("y", "text")], {
        foreignKeys: [
            {
                columns: ["x", "y"],
                refTable: "parent",
                refColumns: ["a", "b"]
            }
        ]
    })
];

test("composite foreign key joins on all columns", () => {
    const check = only(buildDataChecks(family), "ORPHAN");
    assert.equal(check.table, "child");
    assert.equal(check.column, "x, y");
    hasText(check.sql, `"child"."x" IS NOT NULL AND "child"."y" IS NOT NULL`);
    hasText(check.sql, `NOT EXISTS (SELECT 1 FROM "parent" AS "_parent"`);
    hasText(check.sql, `"_parent"."a" = "child"."x" COLLATE BINARY`);
    // text compares as text, the way the converted value will
    hasText(
        check.sql,
        `"_parent"."b" = CAST("child"."y" AS TEXT) COLLATE BINARY`
    );
});

test("no orphan check for a parent that is not copied", () => {
    const checks = buildDataChecks([family[1]]);
    assert.ok(!checks.some((check) => check.code === "ORPHAN"));
});

test("SOURCE_FOREIGN_KEY separates copied columns from the others", () => {
    const check = only(
        buildDataChecks([plan("t", [column("x", "int4")])]),
        "SOURCE_FOREIGN_KEY"
    );
    hasText(check.sql, "pragma_foreign_key_check('t')");
    hasText(check.sql, "pragma_foreign_key_list('t')");
    hasText(check.sql, `NOT IN ('x')`);
    hasText(check.sql, "AS n");
    hasText(check.sql, "AS other");
});

test("quotes identifiers containing a double quote", () => {
    const checks = buildDataChecks([
        plan(`we"ird's`, [column(`co"l`, "bool")], { primaryKey: [`co"l`] })
    ]);
    hasText(only(checks, "BAD_BOOLEAN").sql, `FROM "we""ird's" WHERE`);
    hasText(only(checks, "BAD_BOOLEAN").sql, `"we""ird's"."co""l"`);
    hasText(only(checks, "DUPLICATE_KEY").sql, `GROUP BY "we""ird's"."co""l"`);
    hasText(
        only(checks, "SOURCE_FOREIGN_KEY").sql,
        `pragma_foreign_key_check('we"ird''s')`
    );
});

function database(answer: (sql: string) => Record<string, unknown>): Database {
    return {
        prepare: (sql: string) => ({ get: () => answer(sql) })
    } as unknown as Database;
}

test("excluded rowids are bound, never written into a statement", () => {
    const lists = rowidLists(
        new Map([
            ["parent", new Set([111111n])],
            ["child", new Set([222222n])]
        ])
    );
    const checks = [
        ...tableChecks(family[0], family, lists),
        ...tableChecks(family[1], family, lists)
    ];
    for (const check of checks) {
        assert.doesNotMatch(check.sql, /111111|222222/);
        assert.doesNotMatch(check.scan?.condition ?? "", /111111|222222/);
        assert.doesNotMatch(check.scan?.kept ?? "", /111111|222222/);
    }
    const orphan = only(checks, "ORPHAN");
    hasText(
        orphan.sql,
        `"child"._rowid_ NOT IN (SELECT value FROM json_each(@own))`
    );
    hasText(
        orphan.sql,
        `"_parent"._rowid_ NOT IN (SELECT value FROM json_each(@parent_0))`
    );
    assert.deepEqual(orphan.params, { own: "[222222]", parent_0: "[111111]" });
});

test("a shared scan and a single statement get their parameters", () => {
    const lists = rowidLists(new Map([["t", new Set([7n])]]));
    const plans = [plan("t", [column("a", "bool")], { primaryKey: ["a"] })];
    const bound: unknown[][] = [];
    const db = {
        prepare: () => ({
            get: (...args: unknown[]) => {
                bound.push(args);
                return { n: 0, n0: 0, other: 0 };
            }
        })
    } as unknown as Database;
    runDataChecks(db, tableChecks(plans[0], plans, lists));
    assert.deepEqual(bound, [
        [{ own: "[7]" }],
        [{ own: "[7]" }],
        [{ own: "[7]" }]
    ]);
});

test("row checks of one table share a single scan", () => {
    const statements: string[] = [];
    const checks = buildDataChecks([
        plan("t", [
            column("a", "bool", { notNull: true }),
            column("b", "int4")
        ]),
        plan("u", [column("c", "text")])
    ]);
    const findings = runDataChecks(
        database((sql) => {
            statements.push(sql);
            if (sql.includes("pragma_foreign_key_check")) {
                return { n: 0, other: 0 };
            }
            return sql.endsWith('FROM "t"')
                ? { n0: 0, n1: 2, n2: 5 }
                : { n0: 0, n1: 0 };
        }),
        checks
    );
    assert.equal(statements.filter((sql) => sql.includes("FILTER")).length, 2);
    assert.equal(statements.length, 4);
    assert.deepEqual(
        findings.map(({ code, table, column, count, severity }) => [
            code,
            table,
            column,
            count,
            severity
        ]),
        [
            ["NULL_IN_NOT_NULL", "t", "a", 2, "error"],
            ["BAD_INT4", "t", "b", 5, "error"]
        ]
    );
});

test("a finding names table, column, count and rule, never a value", () => {
    const [found] = runDataChecks(
        database(() => ({ n: 3, secret: "SECRET" })),
        [{ code: "DUPLICATE_KEY", table: "t", column: "a", sql: "SELECT 1" }]
    );
    assert.equal(
        found.message,
        "t.a: 3 rows repeat a key (--drop-rows t:DUPLICATE_KEY)"
    );
    assert.doesNotMatch(JSON.stringify(found), /SECRET/);
});

test("violations on columns that are not copied are a warning", () => {
    const findings = runDataChecks(
        database(() => ({ n: 0, other: 4 })),
        [{ code: "SOURCE_FOREIGN_KEY", table: "t", sql: "SELECT 1" }]
    );
    assert.deepEqual(
        findings.map(({ severity, count }) => [severity, count]),
        [["warning", 4]]
    );
});
