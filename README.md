# QueryParity

QueryParity checks that an application's queries return the same results on two MongoDB versions
before an upgrade.

You give it a MongoDB log from the application's cluster and the connection details of two test
clusters: the **source** (the current version) and the **target** (the version you are upgrading
to). It extracts the application's queries from the log, groups them into patterns, replays them
on both clusters and shows where the results differ.

It runs on your own computer and is used from the browser. It works for any pair of versions
(7 to 8, 8 to 9, and so on): the versions are read from the clusters, never assumed.

- [Requirements](#requirements)
- [Install and start](#install-and-start)
- [Using QueryParity](#using-queryparity)
- [What the results mean](#what-the-results-mean)
- [Safety](#safety)
- [Version risk rules](#version-risk-rules)
- [Settings](#settings)
- [Limits to know about](#limits-to-know-about)
- [Development](#development)
- [Troubleshooting](#troubleshooting)

## Requirements

- **Node.js 22.24 or later** (the current LTS release is fine). Nothing else: no database to
  install, no compiler, no command-line archive tools.
- macOS 12 or later (Apple Silicon or Intel), or Windows 10 / 11 (x64 or ARM64).
- A current version of Chrome, Edge, Firefox or Safari.
- Network access from your computer to both test clusters.

## Install and start

The commands are the same on macOS and Windows.

### 1. Install Node.js

**macOS**: download the macOS installer (`.pkg`) from <https://nodejs.org> and run it. The
installer covers both Apple Silicon and Intel. With Homebrew, `brew install node` works too.

**Windows**: download the Windows installer (`.msi`) from <https://nodejs.org> and run it with the
default options. You do not need to tick "Automatically install the necessary tools": QueryParity
has no native modules to compile. With winget, `winget install OpenJS.NodeJS.LTS` works too.

Then open a **new** terminal (Terminal on macOS; PowerShell, Command Prompt or Windows Terminal on
Windows) and check the version:

```
node --version
```

It must print `v22.24.0` or later.

### 2. Get QueryParity

Copy or clone the project folder to your computer and open a terminal in it:

```
cd path/to/QueryParity
```

On Windows that is for example `cd C:\Users\you\Documents\QueryParity`.

### 3. Install, build, start

```
npm install
npm run build
npm start
```

The terminal then shows:

```
QueryParity 1.0.0
  Open        http://localhost:4317
  Data        ...
  Risk rules  ...
Press Ctrl+C to stop.
```

Open <http://localhost:4317> in your browser. To stop QueryParity, press `Ctrl+C` in the terminal.

The next time, `npm start` is enough. Run `npm install` and `npm run build` again only after
updating the project.

> **Windows, first start:** Windows Defender Firewall may ask whether Node.js may accept network
> connections. QueryParity only listens on your own computer (`127.0.0.1`), so you can answer
> either way.

## Using QueryParity

### 1. Get a log that contains the queries

MongoDB only logs operations slower than `slowms` (100 ms by default), so a normal log holds a
small part of what the application does. To capture every query, lower the threshold on the
application's cluster for a representative period (a business day, a batch window), then put it
back:

```js
// In mongosh, on each node whose log you will download. -1 keeps the profiler off;
// only the log threshold changes.
db.setProfilingLevel(0, { slowms: -1 })

// ... let the application run ...

db.setProfilingLevel(0, { slowms: 100 })
```

Logging every operation adds load and log volume: agree on the period with the customer, and
prefer a node that serves the traffic you want to see. `slowms` is set per node and is reset when
the node restarts. On Atlas this needs a dedicated cluster (M10 or larger); free and shared tiers
neither allow the command nor offer log downloads.

On Atlas, download the **mongod** log of each node from the cluster's *Download Logs* menu (or
with `atlas logs download <hostname> mongodb.gz`). Atlas gives you a `.gz` file; you can upload it
as it is.

Notes:

- Log lines longer than the server's limit (10 KB per attribute by default) are truncated by the
  server. QueryParity lists these queries but marks them *not replayable*. Raising the
  `maxLogSizeKB` server parameter during the capture avoids it.
- If log redaction is enabled (`redactClientLogData`), values are replaced by `###` and the queries
  cannot be replayed.

### 2. Upload and process the log

Click **Upload a log** (on the start page you can also drop the file). Accepted: `.log`, `.gz`, `.zip`, `.tgz` /
`.tar.gz`. An archive may hold several log files; they are read together. Then pick the log in the
dropdown and click **Process log**. Progress is shown while the file is read; large logs take a
few minutes.

Every upload stays in the dropdown until you click **Clear all logs**, which deletes the uploaded
files and everything derived from them (patterns, value sets, test results) after a confirmation.

### 3. Read the patterns

A **pattern** is a group of executions with the same namespace, the same operation and the same
structure; only the values differ. The list shows, for each pattern, its namespace, operation,
number of executions, number of distinct value sets and test status.

Click a pattern to expand it:

- the **query shape**, shown once, with a numbered placeholder (`?1`, `?2`, ...) for each value
  that varies;
- a small **diagram** of the collections it reads, when it joins others;
- **all its value sets** in a table: one column per placeholder, one row per distinct set of
  values, with the number of times it was seen. You can search, sort and filter this table. Long
  arrays and nested objects are collapsed; click one to see it in full.

Above the list you can filter by database, collection, operation and test status, and search.
Filtering on a collection also shows the patterns that reach it through `$lookup`, `$unionWith` or
`$graphLookup`. The **Multi-collection** toggle keeps only patterns that read more than one
collection.

What is extracted:

- Kept: `find`, `aggregate`, `count`, `distinct`, and the filters of `update`, `delete` and
  `findAndModify`. A `getMore` is counted with the query that opened its cursor, once.
- Left out: the `admin`, `local` and `config` databases, `system.*` collections, heartbeats and
  monitoring commands, internal server threads, and the traffic of agents and tools (Atlas agents,
  Compass, mongodump, and so on). The lists are in
  [`packages/server/src/extract/config.ts`](packages/server/src/extract/config.ts).
- Inserts are ignored: they have no filter to compare.

### 4. Connect the two test clusters

Click **Connect** on the *Source* line, paste the connection string of the test cluster running
the current version, and do the same for *Target* with the cluster running the new version. A
user name and password can be typed separately instead of being part of the connection string.

QueryParity shows the version of each cluster. It warns if both run the same version or if the
target is older than the source.

**Both test clusters must hold the same data**, for example two clusters restored from the same
backup. QueryParity compares results; it cannot tell a difference in data from a difference in
behaviour. Nothing should write to them during a test.

Use a database user with **read-only** rights (`readAnyDatabase`, or `read` on the application
databases). QueryParity never writes, and a read-only user makes that a guarantee of the cluster
too.

### 5. Compare

- **Test** on a value set row replays that one execution.
- **Test this pattern** replays every value set of the pattern.
- **Test all** shows how many queries will be executed and asks for confirmation. It can cover
  everything, or only the patterns matching the current filters.

Each query is executed on both clusters. A run executes 5 queries in parallel by default; the
confirmation dialog lets you choose 1 to 10, the timeout per query (30 seconds by default) and the
maximum number of documents compared per query (10,000 by default).

A bar at the bottom shows progress, with **Pause**, **Resume** and **Cancel run**. A query that
fails or times out is recorded as *Error* and the run continues.

Click a status to see what each cluster returned and, for a mismatch, the documents and fields
that differ.

### 6. Export the report

**Export report** produces a self-contained HTML file (readable offline, printable to PDF) or a
JSON file. It contains the source and target versions, the date, the number of results of each
status, the risk rules that matched, and the detail of every mismatch.

## What the results mean

| Status | Meaning |
| --- | --- |
| **Match** | Both clusters returned the same result. |
| **Mismatch** | The results differ. The detail shows documents found on one side only and, for documents found on both sides, the fields that differ. |
| **Inconclusive** | The query has no single correct result, so a difference proves nothing: for example `$sample`, `$rand`, `$$NOW`, a `limit` without a `sort`, a `limit` that cuts through documents with equal sort keys, or a result that changed between two runs on the same cluster. The reason is given. |
| **Error** | The query failed or timed out on at least one cluster. If it fails on one side only, that is a finding in itself. |
| **Skipped** | The query was not executed: it was truncated or redacted in the log, or it writes data (`$out`, `$merge`). |

How results are compared:

- Values are compared with their exact BSON type: `5` (int), `5` (long) and `5.0` (double) are
  different, and so are `null` and `undefined`.
- The **order** of the documents is compared only where the query defines it (a `sort`). Documents
  with equal sort keys may come back in any order.
- The order of **fields** inside a document is not compared.
- Arrays stored in documents are compared in order. Arrays built by the query without a defined
  order (`$lookup`, `$graphLookup`, `$addToSet`, `$push` on unsorted input, `$facet`) are compared
  regardless of position.
- When the results differ, the query is executed a second time on the source. If the source
  disagrees with itself, the result is *Inconclusive* rather than *Mismatch*.

## Safety

**QueryParity never writes to a cluster.**

- Only four commands are ever sent to a cluster under test: `find`, `aggregate`, `count` and
  `distinct`. This is enforced in one place, immediately before a command is sent
  ([`packages/server/src/compare/plan.ts`](packages/server/src/compare/plan.ts) and
  [`executor.ts`](packages/server/src/compare/executor.ts)).
- For an `update`, a `delete` or a `findAndModify`, only the filter is executed, as a `find`: it
  returns the documents the write would have touched.
- A pipeline containing `$out` or `$merge` is refused and reported as *Skipped*.
- Inserts are not read from the log at all.

**Credentials stay in memory.**

- Connection strings and passwords are sent once from the browser to the local server and kept
  only in the memory of that process. They are not written to the database, to a file or to the
  terminal, and they are never sent back to the browser, which only receives host names and
  versions. They are removed from error messages.
- They are gone when you click **Disconnect** or stop QueryParity. You enter them again at the
  next start.
- The server listens on `127.0.0.1` only, so it cannot be reached from another computer.

**Your data stays on your computer.** Uploaded logs, extracted queries (which contain the
application's query values) and test results (which can contain documents from the test clusters)
are stored in your application data folder:

| System | Folder |
| --- | --- |
| macOS | `~/Library/Application Support/QueryParity` |
| Windows | `%LOCALAPPDATA%\QueryParity` (usually `C:\Users\<you>\AppData\Local\QueryParity`) |

**Clear all logs** empties it. The exact path is printed when QueryParity starts. The user
interface needs no internet access.

## Version risk rules

Some behaviour changes between versions are known in advance. They are described in rule files,
one per target version, in the [`rules`](rules) folder: `rules/8.0.json` lists what changes when
upgrading **to** 8.0.

When both clusters are connected, QueryParity applies the rule files whose version lies between
the two: after the source version, up to and including the target version. Upgrading from 7.0 to
8.0 applies `8.0.json`; upgrading from 7.0 to 9.0 would apply `8.0.json` and `9.0.json`; upgrading
from 8.0 to 9.0 applies only `9.0.json`.

Patterns matched by a rule are flagged in the list, with a short explanation when expanded. A flag
is a hint about where to look; the comparison is what tells whether the results really differ.
**Risk rules** in the top bar lists the loaded files and reports any file that could not be read.

The first rule set, `8.0.json`, covers the change in null comparisons: from 8.0, an equality match
on `null` (`{ field: null }`, `$in: [null, ...]`, and `$ne` / `$nin`) no longer matches fields
holding the deprecated BSON type `undefined`, and a `$lookup` on `localField` / `foreignField` no
longer joins `null` with `undefined`.

### Adding or editing rules

Rule files are plain JSON and can be edited with any editor. To cover a new version, add a file
named after it, for example `rules/9.0.json`, then click **Risk rules > Reload** (or restart).
No code change is needed.

```json
{
  "version": "9.0",
  "description": "Behaviour changes when upgrading to MongoDB 9.0 from an earlier version.",
  "rules": [
    {
      "id": "example-rule",
      "severity": "medium",
      "title": "Short title shown in the list",
      "explanation": "What changes, and how to check whether the application is affected.",
      "when": { "usesOperator": ["$exampleOperator"] }
    }
  ]
}
```

- `version`: the version the rules describe the upgrade **to**.
- `id`: unique within the file. `severity`: `high`, `medium` or `low` (default `medium`).
- `when`: the condition a query must meet. Where a list is expected, a single text is accepted.

| Condition | Matches when |
| --- | --- |
| `{ "predicate": { "operator": ["$eq", "$in"], "valueType": "null" } }` | A filter compares a field with one of these operators to a value of one of these BSON types. Both parts are optional. A plain `{ field: value }` counts as `$eq`. For `$in`, `$nin` and `$all`, the type of each element is checked. Types use the names of the `$type` operator: `null`, `undefined`, `string`, `int`, `long`, `double`, `decimal`, `bool`, `date`, `objectId`, `regex`, `array`, `object`, ... Decided per value set, so only the executions with such a value are flagged. |
| `{ "stage": "$lookup", "has": ["localField"], "lacks": ["pipeline"] }` | The pipeline, or a pipeline nested in it, contains this stage. `has` and `lacks` are optional and name options of the stage. |
| `{ "usesOperator": ["$where", "$function"] }` | One of these operators or stages appears anywhere in the query. |
| `{ "operation": ["update", "delete"] }` | The logged operation is one of these: `find`, `aggregate`, `count`, `distinct`, `update`, `delete`, `findAndModify`. |
| `{ "anyOf": [ ... ] }`, `{ "allOf": [ ... ] }`, `{ "not": { ... } }` | Combinations of the above. |

A file with a mistake is ignored and the mistake is shown in the **Risk rules** panel; the other
files still apply.

## Settings

Optional environment variables, read at start:

| Variable | Default | Purpose |
| --- | --- | --- |
| `QUERYPARITY_PORT` (or `PORT`) | `4317` | Port of the local web server. |
| `QUERYPARITY_DATA_DIR` | see [Safety](#safety) | Folder for uploaded logs and the local database. |
| `QUERYPARITY_RULES_DIR` | `rules` in the project folder | Folder of the risk rule files. |
| `QUERYPARITY_HOST` | `127.0.0.1` | Address to listen on. Leave it unchanged: QueryParity has no login, and any other address would expose it to the network. |

Setting one for a single start:

```
# macOS (Terminal)
QUERYPARITY_PORT=8080 npm start

# Windows (PowerShell)
$env:QUERYPARITY_PORT = "8080"; npm start

# Windows (Command Prompt)
set QUERYPARITY_PORT=8080 && npm start
```

## Limits to know about

- **Same data on both clusters.** See [Connect the two test clusters](#4-connect-the-two-test-clusters).
- **Only logged queries are tested.** Without lowering `slowms`, fast queries are not in the log.
- **Document limit.** By default the first 10,000 documents of each result are compared. A query
  that returns more, with no sort, is *Inconclusive*; raise the limit in the **Test all** dialog to
  compare it fully.
- **Results, not performance.** QueryParity does not compare execution times or query plans.
- **Structured logs only.** MongoDB 4.4 and later write logs as JSON. Older text logs are not
  supported.
- **Session state is not replayed.** Transactions, read concern, read preference and the
  `comment` of a query are left out; each query is replayed on its own.
- **Queries that depend on the moment** (`$$NOW`, `$rand`, `$sample`, tailable cursors, change
  streams) cannot be compared and are reported as *Inconclusive* or *Skipped*.
- **QueryParity's own traffic is left out** when you process a log taken from a cluster it has
  tested (it connects with the application name `QueryParity`).
- One comparison run at a time; one person at a time.

## Development

```
npm run dev          # server with restart on change + UI with hot reload, on http://localhost:5173
npm test             # unit tests
npm run typecheck    # TypeScript, strict mode, all packages
```

The project is an npm workspace, entirely in TypeScript:

| Folder | Content |
| --- | --- |
| `packages/shared` | Types and formatting shared by the server and the UI. |
| `packages/server` | Node.js server: log reading (`ingest`), query extraction and patterns (`extract`), replay and comparison (`compare`), risk rules (`rules`), report (`report`), local SQLite store (`store`, `db.ts`). |
| `packages/web` | React user interface (TanStack Table and Virtual). |
| `rules` | Risk rule files, one per target version. |
| `scripts` | Development helper, as a Node.js script so it runs the same on every system. |

Local storage uses the SQLite module built into Node.js (`node:sqlite`), and archives (`.gz`,
`.zip`, `.tgz`) are read in JavaScript, so there is nothing to compile and no external tool to
install on either system.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| `QueryParity needs Node.js 22.24 or later` | Install a newer Node.js, then open a new terminal. |
| `Port 4317 is already in use` | Another program, or another QueryParity, uses the port. Stop it, or choose another port with `QUERYPARITY_PORT` (see [Settings](#settings)). |
| The page says the interface has not been built | Run `npm run build`, then `npm start`. |
| `ExperimentalWarning: SQLite is an experimental feature` at start | Some Node.js versions print this for the built-in SQLite module. It is harmless. |
| PowerShell: `npm.ps1 cannot be loaded because running scripts is disabled` | Use `npm.cmd` instead of `npm` (`npm.cmd install`, ...), or use Command Prompt. |
| Cannot connect to a cluster | Check that your IP address is in the Atlas IP access list, that the user exists on this cluster, and that a VPN is on if the cluster needs one. With a private endpoint or peering, start QueryParity on a computer inside that network. |
| No pattern after processing | The log has no application query slower than `slowms`. See [Get a log that contains the queries](#1-get-a-log-that-contains-the-queries). Also check that it is a `mongod` log and not a `mongos` audit or an agent log. |
| Many queries are "not replayable" | They were truncated (long `$in` lists, large pipelines) or redacted in the log. See the notes in the same section. |
| Everything is a *Mismatch* | The two clusters probably do not hold the same data. |
| Start over | **Clear all logs** in the interface, or stop QueryParity and delete the data folder. |
