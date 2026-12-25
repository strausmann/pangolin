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
