# Port autonomous-maintenance to Node.js and TypeScript

The Node.js and TypeScript app should match the observable behavior of autonomous-maintenance. At app revision `8a08c2dcb064db9b6db86175a2e11a6f2ba888e9`, the CLI only prints a banner. The smoke test does not assert stdout, and a pre-existing `dist/index.js` can satisfy its build check. This revision contains no maintenance workflow to use as a reference, so parity is unverified.

## 1. Pin and document the reference CLI

The reference is [Haiasel/autonomous-maintenance](https://github.com/Haiasel/autonomous-maintenance) at commit `4a0124ca26f91cf32f85fb76416daa6e1ca1da41`. Run it as `python -m autonomous_maintenance` with Python 3.13 and the reference package dependencies. The CLI accepts `-h` and `--help` globally and on each subcommand. All maintenance commands require `AUTOMAINTAINER_DSN`. The CLI does not read stdin. The optional scenario is its only direct file input.

| Command and inputs | Expected success with status 0 and empty stderr | Representative failure with status 1 and empty stdout |
| --- | --- | --- |
| `migrate` | Empty stdout. Applies and records pending migrations under a PostgreSQL transaction lock. Repeating it skips applied migrations. | A database connection failure writes a persistence error to stderr. |
| `schedule-add NAME REPOSITORY --objective TEXT --interval-seconds N [--first-due ISO_TIMESTAMP] [--scenario JSON_PATH]` | Prints the new UUID and inserts an enabled schedule. Resolves the repository against the working directory. The interval is 1 through 31,536,000 seconds. The due time defaults to current UTC time and requires a timezone when supplied. The scenario defaults to the built-in simulation. | A missing scenario file writes an OS error. An out-of-range interval or a timezone-free due time writes a validation error. |
| `schedule-list` | Prints one line per schedule in due time and UUID order, with two spaces between the UUID, state, ISO timestamp, and name. An empty table produces empty stdout. Reads the database. | A missing schedule table writes a persistence error. |
| `schedule-enable SCHEDULE_ID`, `schedule-disable SCHEDULE_ID` | Empty stdout. Updates the enabled flag for the given UUID. | An unknown UUID writes `Maintenance schedule does not exist` followed by a newline. |
| `run-due [--limit N]` | Processes pending occurrences and claims due schedules, persisting workflows and advancing schedule due times. Prints the run UUID and state separated by two spaces for each outcome. The default limit is 10 and the range is 1 through 100. | A limit of 0 writes `Batch size must be an integer from 1 to 100` followed by a newline. |
| `report RUN_ID` | Reads the saved checkpoint for the UUID and writes its Markdown report to stdout. | An unknown UUID writes `Workflow run does not exist` followed by a newline. |

The pinned source was exported into a disposable directory and run with the local Python environment. Top-level `--help` printed usage and exited 0 with empty stderr. Omitting the command, using an unknown command, and passing `report bad` each exited 2 with empty stdout and an argument diagnostic on stderr. A valid invocation of each of the seven subcommands with `AUTOMAINTAINER_DSN` unset exited 2 with empty stdout and ended stderr with `python -m autonomous_maintenance: error: Set AUTOMAINTAINER_DSN to the PostgreSQL connection string`. These cases exited before any database operation. The database-backed expectations above come from source inspection and still require execution against a disposable PostgreSQL instance.

The first workflow is `schedule-list`. In a disposable PostgreSQL database configured to return UTC timestamps, set `AUTOMAINTAINER_DSN`, run the reference's `migrate`, then run `schedule-add weekly . --objective "Check fixtures" --interval-seconds 60 --first-due 2030-01-01T00:00:00+00:00` from an empty disposable repository directory. Capture its generated UUID and use identical database fixtures for both CLIs. Invoke `python -m autonomous_maintenance schedule-list` and `npm start -- schedule-list`. Compare the CLI output after excluding npm's script header, or set `npm_config_loglevel=silent`. Expect one newline-terminated line of the form `<uuid>  enabled  2030-01-01T00:00:00+00:00  weekly`, empty stderr, status 0, and no database or repository changes.

The pinned Python CLI was verified against disposable PostgreSQL 17 in UTC. Migration and fixture registration exited 0 with empty stderr. Listing returned the expected UUID, enabled state, UTC due time, and schedule name on one newline-terminated line. Repeating the list returned the same output, and the fixture directory remained empty.

**Acceptance.** The pinned revision can be checked out and run, and the inventory can be verified against it. Select the smallest end-to-end maintenance workflow from that inventory. Record a disposable fixture, the invocation, and the expected output, exit status, and side effects for the selected workflow.

## 2. Port the first workflow

Implement the selected workflow in `src/index.ts`, replacing the banner-only behavior. Keep the existing `npm start` entry point and pass CLI arguments through it as needed.

**Acceptance.** Run `npm run typecheck` and `npm run build`, then invoke the workflow with `npm start` against a disposable fixture. Run the pinned reference against an identical fixture. Compare stdout, stderr, exit status, and expected file changes or other side effects.

## 3. Assert the workflow result

In `test/smoke.test.mjs`, return stdout from the npm helper after checking the exit status. Run the workflow against a deterministic fixture and assert the expected result in stdout.

**Acceptance.** Run `npm test` with the implemented workflow and verify that it passes. In a disposable copy, replace the entry point with the banner-only version and verify that the smoke test fails at the output assertion.

## 4. Verify a fresh build

In `test/smoke.test.mjs`, create a temporary project directory with the source, build configuration, and dependencies needed for the build. Start without `dist`. Run the build and `npm start` from that directory, checking that the build creates `dist/index.js` before starting the CLI. Remove the temporary directory even if the test fails.

**Acceptance.** In a disposable checkout, leave a stale `dist/index.js` and substitute a build command that exits successfully without emitting files. Verify that the smoke test fails at the generated-entry-point check. Restore the real build and verify that the test passes.

## 5. Complete CLI parity

Port the remaining commands and supported behaviors from the inventory. Turn the reference cases into repeatable comparisons using identical disposable inputs for both apps.

**Acceptance.** Every inventoried command has passing comparisons for its documented success and failure cases, including outputs, exit codes, and side effects.

### Running the comparison suite

Use a disposable PostgreSQL server and a Python 3.13 environment with the pinned reference installed. The database role must be able to create and drop databases. The suite creates separate databases with UTC timestamps, compares the seven commands, and removes those databases afterward.

```sh
npm ci
AUTOMAINTAINER_TEST_DSN='postgres://postgres@127.0.0.1:55432/postgres' \
AUTOMAINTAINER_REFERENCE_PYTHON='/absolute/path/to/reference/.venv/bin/python' \
npm test
```

The scheduler runs stored mock scenarios up to the implementation approval gate. Claiming a due occurrence persists its pending run and advances its schedule in one transaction. The Node CLI locks the pending run while committing the mock stage, so an interrupted transaction leaves that stage available for a later tick.
