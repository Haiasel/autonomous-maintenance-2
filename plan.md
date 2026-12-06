# Port autonomous-maintenance to Node.js and TypeScript

The Node.js and TypeScript app should match the observable behavior of autonomous-maintenance. At app revision `8a08c2dcb064db9b6db86175a2e11a6f2ba888e9`, the CLI only prints a banner. The smoke test does not assert stdout, and a pre-existing `dist/index.js` can satisfy its build check. This revision contains no maintenance workflow to use as a reference, so parity is unverified.

## 1. Pin and document the reference CLI

Identify the original autonomous-maintenance repository and record its URL and full commit hash here. Use that revision for all parity comparisons. Before selecting a workflow to port, inventory the reference CLI's commands, arguments, options, environment and configuration inputs, and any stdin or file inputs. For each command, record stdout, stderr, exit codes, and side effects for success and representative failure cases.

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
