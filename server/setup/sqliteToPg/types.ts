export type Dialect = "pg" | "sqlite";

export type ColumnMeta = {
    name: string;
    type: string;
    notNull: boolean;
    hasDefault: boolean;
    autoIncrement: boolean;
    maxLength?: number;
};

export type ForeignKeyMeta = {
    columns: string[];
    refTable: string;
    refColumns: string[];
};

export type UniqueMeta = {
    columns: string[];
    // predicate of a partial unique index
    where?: string;
};

export type TableMeta = {
    name: string;
    columns: ColumnMeta[];
    primaryKey: string[];
    uniques: UniqueMeta[];
    foreignKeys: ForeignKeyMeta[];
};

export type Catalog = Map<string, TableMeta>;

export type ColumnKind = "bool" | "int4" | "int8" | "real" | "text";

// Every code that can stop a migration. Warning-only codes are not listed.
export const ERROR_CODES = [
    // schema fingerprint
    "MISSING_TABLE",
    "MISSING_COLUMN",
    "TYPE_MISMATCH",
    "NOT_NULL_MISMATCH",
    "PRIMARY_KEY_MISMATCH",
    "UNEXPECTED_UNIQUE",
    // source file and target database
    "SOURCE_ENCODING",
    "SOURCE_WAL",
    "SOURCE_HOT_JOURNAL",
    "SOURCE_INTEGRITY",
    "SOURCE_WITHOUT_ROWID",
    "SEQUENCE_OUT_OF_RANGE",
    "TARGET_NOT_EMPTY",
    "TARGET_NO_JOURNAL",
    // loss rule
    "DATA_LOSS",
    "SKIPPED_PARENT",
    "UNKNOWN_OPTION_NAME",
    // data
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
    "SOURCE_FOREIGN_KEY"
] as const;

export type Difference = {
    kind:
        | "tableOnlyPg"
        | "tableOnlySqlite"
        | "columnOnlyPg"
        | "columnOnlySqlite"
        | "foreignKeyOnlyPg"
        | "foreignKeyOnlySqlite"
        | "uniqueOnlyPg"
        | "uniqueOnlySqlite"
        | "notNull"
        | "primaryKey"
        | "autoIncrement"
        | "typePair";
    table: string;
    column?: string;
    detail?: string;
};
