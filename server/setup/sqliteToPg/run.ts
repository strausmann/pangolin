// The command line and the order of a run: check everything, then copy, then
// count again.
//
// No output of this file holds the connection string or a value of a row. An
// error that carries a code is reduced to that code, because its message may
// quote either.
import SQLite, { type Database } from "better-sqlite3";
import { Client } from "pg";
import { APP_VERSION } from "../../lib/consts";
import { loadDrizzleCatalog } from "./catalog";
import { copyTable } from "./copy";
import {
    checkEncoding,
    checkHotJournal,
    checkIntegrity,
    checkJournalMode,
    checkTargetEmpty,
    checkTargetJournal,
    checkWithoutRowid
} from "./environmentChecks";
import { parseDropRule, resolveExclusions, type DropRule } from "./exclusions";
import {
    analyzeTarget,
    checkHighWaterMarks,
    resetSequences,
    truncateTarget
} from "./finalize";
import {
    introspectPg,
    introspectSqlite,
    readSourceCounts,
    readSqliteSequences,
    readTargetCounts
} from "./introspect";
import {
    checkSchema,
    checkSourceVersion,
    finding,
    isIgnored,
    planCopy,
    type Finding,
    type TableCopyPlan
} from "./preflight";
import { buildReport, formatFindings, formatTable } from "./report";
import { columnKinds } from "./typePairs";
import type { Catalog } from "./types";

export type Options = {
    sqlitePath: string;
    pgUrl: string;
    batchSize: number;
    skipTables: string[];
    acceptLoss: string[];
    dropRows: DropRule[];
    truncate: boolean;
    dryRun: boolean;
};

export type MigrationDeps = {
    openSource(path: string): Database;
    connectTarget(url: string): Promise<Client>;
};

export const HELP = `Copies the data of a Pangolin SQLite database into PostgreSQL.

Usage: node dist/migrate-sqlite-to-pg.mjs --sqlite <file> [options]

The target has to carry the schema of the same Pangolin version already (run
dist/migrations.mjs against it first). Stop Pangolin before you start.

  --sqlite <file>         SQLite database, opened read only (required)
  --pg <url>              PostgreSQL connection string. It shows up in the
                          process list: prefer the environment variable
                          POSTGRES_CONNECTION_STRING
  --batch-size <rows>     rows per transaction (default 5000)
  --skip-table <table>    do not copy this table (repeatable)
  --accept-loss <name>    leave out data of a table or table.column that only
                          the source has (repeatable)
  --drop-rows <table>:<CODE>
                          leave out the rows of a table that a data check
                          reports under CODE (repeatable)
  --truncate              empty the target tables before the copy
  --dry-run               check and count only, write nothing
  --help                  show this text

Exit codes: 0 done, 1 row counts differ after the copy, 2 a check failed and
nothing was written, 3 runtime error or interrupted, 64 wrong usage.
`;

export class UsageError extends Error {
    name = "UsageError";
}

const SINGLE = ["--sqlite", "--pg", "--batch-size"];
const REPEATABLE = ["--skip-table", "--accept-loss", "--drop-rows"];
const FLAGS = ["--truncate", "--dry-run"];

// A message never quotes an argument that is not a plain option name: any
// other one may be a misplaced connection string.
function readArgs(argv: string[]): Map<string, string[]> {
    const given = new Map<string, string[]>();
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index];
        const equals = argument.indexOf("=");
        const name = equals < 0 ? argument : argument.slice(0, equals);
        let value = equals < 0 ? undefined : argument.slice(equals + 1);
        const flag = FLAGS.includes(name);
        if (!flag && !SINGLE.includes(name) && !REPEATABLE.includes(name)) {
            throw new UsageError(
                /^--[a-z-]+$/.test(name)
                    ? `unknown option ${name}`
                    : `unexpected argument number ${index + 1}`
            );
        }
        if (given.has(name) && !REPEATABLE.includes(name)) {
            throw new UsageError(`${name} is given more than once`);
        }
        if (flag) {
            if (value !== undefined) {
                throw new UsageError(`${name} takes no value`);
            }
            value = "";
        } else {
            value ??= argv[++index];
            if (!value || value.startsWith("--")) {
                throw new UsageError(`${name} needs a value`);
            }
        }
        given.set(name, [...(given.get(name) ?? []), value]);
    }
    return given;
}

function dropRule(value: string): DropRule {
    try {
        return parseDropRule(value);
    } catch (error) {
        const { message } = error as Error;
        throw new UsageError(message.replace(value, "<value>"));
    }
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv): Options {
    const given = readArgs(argv);
    const sqlitePath = given.get("--sqlite")?.[0];
    if (!sqlitePath) {
        throw new UsageError("--sqlite <file> is required");
    }
    const pgUrl = given.get("--pg")?.[0] ?? env.POSTGRES_CONNECTION_STRING;
    if (!pgUrl) {
        throw new UsageError(
            "a connection string is required: set POSTGRES_CONNECTION_STRING or use --pg"
        );
    }
    const size = given.get("--batch-size")?.[0] ?? "5000";
    if (!/^[1-9]\d*$/.test(size) || !Number.isSafeInteger(Number(size))) {
        throw new UsageError("--batch-size needs a positive integer");
    }
    return {
        sqlitePath,
        pgUrl,
        batchSize: Number(size),
        skipTables: given.get("--skip-table") ?? [],
        acceptLoss: given.get("--accept-loss") ?? [],
        dropRows: (given.get("--drop-rows") ?? []).map(dropRule),
        truncate: given.has("--truncate"),
        dryRun: given.has("--dry-run")
    };
}

const defaultDeps: MigrationDeps = {
    openSource: (path) =>
        new SQLite(path, { readonly: true, fileMustExist: true }),
    async connectTarget(connectionString) {
        const client = new Client({ connectionString });
        // without a listener a lost connection ends the process on the spot;
        // the next query reports it instead
        client.on("error", () => {});
        await client.connect();
        return client;
    }
};

// A run: what it was asked to do, how it prints, and where it is.
type Run = {
    options: Options;
    out(text: string): void;
    err(text: string): void;
    // what is being done, for the error message
    step: string;
    findings: Finding[];
};

type Checked = {
    plans: TableCopyPlan[];
    excluded: Map<string, Set<bigint>>;
    rowCounts: Map<string, number>;
    sequences: Map<string, bigint>;
    pgLive: Catalog;
};

function hasError(findings: Finding[]): boolean {
    return findings.some(({ severity }) => severity === "error");
}

// Rows in a table that is not copied survive --truncate, so say so.
function targetFindings(
    counts: Map<string, number>,
    plans: TableCopyPlan[],
    truncate: boolean
): Finding[] {
    const planned = new Set(plans.map(({ table }) => table));
    return checkTargetEmpty(counts, truncate).map((entry) =>
        truncate && !planned.has(entry.table)
            ? {
                  ...entry,
                  message: `target table ${entry.table} holds ${entry.count} rows, it is not part of the copy and keeps them`
              }
            : entry
    );
}

// Reads only. Fills run.findings and returns nothing if the schemas are too
// far apart to look at the data.
async function check(
    run: Run,
    db: Database,
    client: Client
): Promise<Checked | undefined> {
    const { options, findings } = run;
    run.step = "checking the source and the target";
    run.out("checking the schemas");
    findings.push(
        ...checkEncoding(db),
        ...checkJournalMode(db),
        ...checkIntegrity(db)
    );
    const sqliteLive = introspectSqlite(db);
    const pgLive = await introspectPg(client);
    const copied = [...sqliteLive.keys()].filter(
        (table) =>
            pgLive.has(table) &&
            !isIgnored(table) &&
            !options.skipTables.includes(table)
    );
    const pgExpected = loadDrizzleCatalog("pg");
    const sqliteExpected = loadDrizzleCatalog("sqlite");
    findings.push(
        ...checkWithoutRowid(db, copied),
        ...(await checkTargetJournal(client)),
        ...checkSchema(pgExpected, pgLive, "pg"),
        ...checkSchema(sqliteExpected, sqliteLive, "sqlite")
    );
    run.step = "reading the migration journal of the source";
    findings.push(...checkSourceVersion(db, APP_VERSION));
    if (hasError(findings)) {
        return undefined;
    }

    run.step = "checking the data";
    run.out("checking the data");
    const { rowCounts, nonNullCounts } = readSourceCounts(db, sqliteLive);
    const planned = planCopy({
        pgExpected,
        pgLive,
        sqliteLive,
        kinds: columnKinds(pgExpected, sqliteExpected),
        rowCounts,
        nonNullCounts,
        skipTables: options.skipTables,
        acceptLoss: options.acceptLoss
    });
    findings.push(...planned.findings);
    const { plans } = planned;
    const exclusions = resolveExclusions(db, plans, options.dropRows);
    const sequences = readSqliteSequences(db);
    findings.push(
        ...exclusions.findings,
        ...exclusions.dropped.map(({ table, code, rows }) =>
            finding(
                "DROPPED_ROWS",
                "warning",
                table,
                `${table}: ${rows} rows left out by --drop-rows ${table}:${code}`,
                { count: rows }
            )
        ),
        ...checkHighWaterMarks(plans, sequences, pgLive)
    );
    run.step = "counting the target rows";
    const counts = await readTargetCounts(client, pgLive);
    findings.push(...targetFindings(counts, plans, options.truncate));
    return {
        plans,
        excluded: exclusions.excluded,
        rowCounts,
        sequences,
        pgLive
    };
}

function countsToCopy({ plans, rowCounts, excluded }: Checked): string {
    const rows = plans
        .map(({ table }) => ({
            table,
            source: rowCounts.get(table)!,
            dropped: excluded.get(table)?.size ?? 0
        }))
        .filter(({ source }) => source > 0);
    return formatTable([
        ["table", "source", "dropped", "to copy"],
        ...rows.map(({ table, source, dropped }) => [
            table,
            source,
            dropped,
            source - dropped
        ])
    ]);
}

// Everything that writes, and the recount. Returns the exit code.
async function migrate(
    run: Run,
    db: Database,
    client: Client,
    checked: Checked,
    signal: AbortSignal
): Promise<number> {
    const { options } = run;
    const { plans, excluded, rowCounts, sequences, pgLive } = checked;
    // signals arrive while a query is awaited and take effect here
    const proceed = (step: string) => {
        signal.throwIfAborted();
        run.step = step;
    };

    if (options.truncate) {
        proceed("emptying the target");
        await truncateTarget(client, plans);
    }
    const inserted = new Map<string, number>();
    for (const plan of plans) {
        proceed(`copying ${plan.table}`);
        const started = Date.now();
        const rows = await copyTable(
            db,
            client,
            plan,
            options.batchSize,
            excluded.get(plan.table) ?? new Set(),
            signal
        );
        inserted.set(plan.table, rows);
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        run.out(`${plan.table}: ${rows} rows in ${seconds} s`);
    }
    proceed("moving the sequences");
    const moved = await resetSequences(client, plans, sequences);
    run.out(`${moved} sequences moved`);
    proceed("refreshing the statistics");
    await analyzeTarget(client);

    proceed("counting again");
    const counts = await readTargetCounts(
        client,
        new Map(plans.map(({ table }) => [table, pgLive.get(table)!]))
    );
    signal.throwIfAborted();
    const rows = plans.map(({ table }) => ({
        table,
        source: rowCounts.get(table)!,
        dropped: excluded.get(table)?.size ?? 0,
        target: counts.get(table)!
    }));
    for (const { table, source, dropped } of rows) {
        const copied = inserted.get(table)!;
        if (copied !== source - dropped) {
            run.findings.push(
                finding(
                    "COUNT_MISMATCH",
                    "error",
                    table,
                    `${table}: ${copied} rows were inserted, expected ${source - dropped}`
                )
            );
        }
    }
    const report = buildReport(rows, run.findings);
    run.out(report.text);
    return report.ok ? 0 : 1;
}

const CONNECTING = "connecting to PostgreSQL";

// The message of our own errors is safe to print: they name tables and codes
// only. Anything else is reduced to its code.
function describe(error: unknown, step: string): string {
    const { code, message } = (error ?? {}) as Error & { code?: unknown };
    // whatever a connection error says may quote the connection string
    if (step === CONNECTING) {
        return `cannot connect to PostgreSQL (code ${typeof code === "string" ? code : "unknown"})`;
    }
    if (typeof code === "string") {
        // names both tables and nothing else
        if (
            code === "SQLITE_ERROR" &&
            message.startsWith("foreign key mismatch")
        ) {
            return `${step} failed: ${message}`;
        }
        return `${step} failed (code ${code})`;
    }
    if ((error as Error | undefined)?.constructor === Error) {
        return message;
    }
    return `${step} failed (unexpected error)`;
}

const SIGNALS = ["SIGINT", "SIGTERM"] as const;

// Runs the writing part with the signals turned into an abort. A second signal
// acts as usual.
async function interruptible(
    run: Run,
    write: (signal: AbortSignal) => Promise<number>
): Promise<number> {
    const controller = new AbortController();
    const listeners = SIGNALS.map((name) => {
        const listener = () => controller.abort(name);
        process.once(name, listener);
        return { name, listener };
    });
    try {
        return await write(controller.signal);
    } catch (error) {
        const { aborted, reason } = controller.signal;
        const rerun = "the target is incomplete, run again with --truncate";
        if (aborted) {
            run.err(`interrupted by ${reason}: ${rerun}`);
        } else {
            run.err(`error: ${describe(error, run.step)}`);
            run.err(rerun);
        }
        return 3;
    } finally {
        listeners.forEach(({ name, listener }) =>
            process.removeListener(name, listener)
        );
    }
}

export async function runMigration(
    options: Options,
    deps: MigrationDeps = defaultDeps
): Promise<number> {
    // should a message ever quote it, through an option value for example
    const redact = (text: string) =>
        text.replaceAll(options.pgUrl, "<connection string>");
    const run: Run = {
        options,
        out: (text) => console.log(redact(text)),
        err: (text) => console.error(redact(text)),
        step: "checking the source file",
        findings: []
    };
    // errors first, all of them; then the end of a run that may not write
    const refuse = () => {
        const errors = run.findings.filter(
            ({ severity }) => severity === "error"
        ).length;
        run.out(formatFindings(run.findings));
        run.err(`${errors} errors: nothing was written`);
        return 2;
    };

    let db: Database | undefined;
    let client: Client | undefined;
    try {
        // before the file is opened, which may try to recover it
        run.findings.push(...checkHotJournal(options.sqlitePath));
        if (hasError(run.findings)) {
            return refuse();
        }
        run.step = "opening the source";
        db = deps.openSource(options.sqlitePath);
        // one snapshot for the checks, the copy and the counts
        db.exec("BEGIN");
        run.step = CONNECTING;
        client = await deps.connectTarget(options.pgUrl);
        run.step = "preparing the session";
        await client.query("SET search_path = public");
        await client.query("SET statement_timeout = 0");

        const checked = await check(run, db, client);
        if (!checked || hasError(run.findings)) {
            return refuse();
        }
        if (run.findings.length > 0) {
            run.out(formatFindings(run.findings));
        }
        if (options.dryRun) {
            run.out(countsToCopy(checked));
            run.out("dry run: nothing was written");
            return 0;
        }
        const source = db;
        const target = client;
        return await interruptible(run, (signal) =>
            migrate(run, source, target, checked, signal)
        );
    } catch (error) {
        // what was found before the failure is still worth reading
        if (run.findings.length > 0) {
            run.out(formatFindings(run.findings));
        }
        const missing =
            run.step === "checking the source file" &&
            (error as NodeJS.ErrnoException).code === "ENOENT";
        run.err(
            `error: ${missing ? "the source file does not exist" : describe(error, run.step)}`
        );
        return 3;
    } finally {
        // a failing close does not change how the run ended
        try {
            db?.close();
        } catch {}
        try {
            await client?.end();
        } catch {}
    }
}
