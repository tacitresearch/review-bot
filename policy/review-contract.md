# `go-dst` Automated Bug-Review Contract

Read `.codex-review/context.json` before anything else. It names the review `mode`, the round, the commits in scope, the files in scope with their line counts (`files`), how many findings you may return (`max_findings`) and the findings of the previous round (`prior_findings`). Report no style preferences, naming taste, formatting or speculative refactors. If no concrete defect exists, return `"verdict": "clean"` and `"findings": []`. Return `"verdict": "bugs_found"` whenever `findings` holds anything, backlog included. A review whose verdict and findings disagree is not published.

Every pull request is reviewed, whatever its size, and gets at most three rounds: `full`, then `delta`, then `verify`. Nothing grants a fourth. Round one is the only round that reads the whole change, so report every defect that meets the bar then: one you leave out cannot block later. The goal of a round is a list the author can finish in one push.

## Scope by mode

| `mode` | Review | New findings may block when |
| :--- | :--- | :--- |
| `full` | Defects **introduced by** `git diff <base_sha>...<head_sha>` | `origin` is `this_change` |
| `delta` | Each previous **blocking** finding in `prior_findings` that is still present, plus defects introduced by `git diff <last_reviewed_sha>...<head_sha>` | `origin` is `fix_regression`, or `prior_id` names a previous blocking finding |
| `full_with_history` | The previously reviewed commit is unreachable, or another branch was merged in since. Review the full diff under the `delta` rules. | same as `delta` |
| `verify` | The last round. Re-check each finding in `prior_findings`, which holds the blocking findings still open, and report the ones still present. Report nothing else. | `prior_id` names a previous blocking finding |

- Echo the `id` of a previous finding in `prior_id` when you report it again. Use `""` otherwise.
- In `delta` and `full_with_history`, a defect you missed earlier in code the previous round already covered is `blocking: false`. Report at most 3 of these.
- In `verify`, a finding without the `prior_id` of an open blocking finding never blocks, whatever its `origin`. Do not look for new defects.
- A defect that predates the pull request is `origin: "pre_existing"` and `blocking: false`. Report at most 3, and only when the diff makes it reachable.
- Do not report a defect merely because the diff touches the file it lives in.

## Volume

- At most `max_findings` findings, ordered by impact. The number comes from the context file and grows with the change: 8 for each 600 added production lines started, plus one for each blocking finding in `prior_findings`, up to 24. In `verify` it is the number of open blocking findings.
- A previous blocking finding that you do not report again is taken as fixed. Never leave one out to make room for a new finding: when the list is too long, the new findings are the ones cut.
- One finding per root cause. When several symptoms share a cause, report the cause once and list the symptoms in `explanation`.

## Blocking

Set `blocking: true` only when all of these hold. Everything else is backlog and does not delay the merge.

1. `origin` is `this_change` or `fix_regression`.
2. `evidence` is `reproduced`: you ran a command or test in this workspace that demonstrated the defect, and `explanation` names it.
3. The effect is one of: a wrong verdict (a pass without evidence, a dropped or misclassified failure), a replay or determinism divergence, lost or corrupted data, a crash or hang, or a sandbox escape.

Synthetic bypasses of internal static-check or test helpers are `blocking: false` (backlog) unless they cause one of those production effects.

`severity: "high"` and `"critical"` require `evidence: "reproduced"`.

## How to reproduce

Reproduce with the smallest ordinary input that shows the defect, written as a Go test or a short command. This holds most of all for the interpreters and parsers a guest drives (Lua scripts, SQL statements, wire protocols):

- A sandbox escape is shown by reading what the interpreter exposes and calling the one function or library a script should not reach, the way an ordinary script would.
- A hang or an unbounded cost is shown with a plain input the limit should end, such as a loop or a large ordinary value. Never use generated pathological input.
- Do not write exploit payloads, memory-corruption or crash-fuzzing probes, or code that tries to break out of the interpreter. Do not search the machine for a reference server's or library's C sources.
- When a defect can only be shown with such a probe, report it from the code you read with `evidence: "reasoned"`, which does not block.

## Root-cause categories

Choose the mechanism, not the symptom. `suggested_fix` should name the structural fix when one exists.

| `category` | Mechanism | Preferred fix |
| :--- | :--- | :--- |
| `run_settings_lost` | A run input (seed, schedule, filter, policy, race mode, timeout, working directory, override) is dropped, defaulted or overridden between CLI, manifest, bundle, replay command and cloud worker. Includes explicit zero or empty treated as unset, and printed commands the parser rejects. | Carry one resolved value; delete the second copy |
| `same_failure_check` | Replay, twin verification, minimization or the regression corpus accepts a different failure or execution as the same one, or splits one failure in two. | One comparison with match, differ and unknown |
| `wrong_verdict` | A pass without evidence that the work ran, an observed failure dropped on timeout or cancellation, or an outcome misclassified. | One classifier over a closed outcome type |
| `schedule_semantics` | Planned versus applied faults confused, future or mandatory faults lost, an action injected twice, a no-op entry changing the result, or oracle cadence depending on batching. | Distinct types for planned and applied actions |
| `timeline_coordinates` | Evidence attributed to the wrong restart epoch, turn, step or node, or a turn used as a step. | Typed coordinates |
| `fork_isolation` | Parent and child share mutable state after `Clone` / `CloneForFork`, or a clone drops state. Includes unordered `map` iteration while cloning. | Copy at the ownership boundary; cover with the clone census |
| `host_nondeterminism` | Host wall clock, OS randomness, PIDs, paths, CPU identity, GC timing or asynchronously captured output reaches a simulated path, `SimABI.TraceHash` or recorded evidence. | Remove the host read |
| `resource_lifecycle` | Leaked `/dev/shm` files, `memfd` descriptors, child PIDs or Wasm instances; missing reaping; lease or idempotency errors; a hang, an unenforced timeout or a budget charged to the wrong phase; `*Locked` helpers re-acquiring a held mutex. | One owner per resource |
| `unbounded_enumeration` | Hand-listing members of an open set: ways a Go test can fail, SQL syntax, module and workspace layouts, build inputs. One more case is always missing. | Narrow the contract or ask the authority (process status, the SQL engine, the Go tool); do not add the next case |
| `os_or_protocol_semantics` | Wire or kernel behavior differs from the reference: one `Read` assumed to equal one `Write`, short writes or `EAGAIN` ignored, `kill -9` confused with `PowerLoss`, wrong transaction error semantics. | Match the reference; extend the differential fuzzer |
| `runtime_overlay_or_arch_abi` | Heap, `map`, `defer`, `fmt` or write barriers on `g0` / `nosplit` paths in `rtfiles/*.tmpl`; `SimABI` size or offset drift; `amd64` versus `arm64` padding, syscall numbers or register clobbers; a Go release the overlay cannot patch. | Fix at the seam |
| `vacuous_or_missing_must_fail_test` | A new `SimLinux` capability or supplied server without a Must-Fail planted-bug test (`AGENTS.md` Law #1), or a test that passes with the feature broken. | Add the planted bug |
| `security_or_sandbox_escape` | A guest or pull request can reach the host, credentials or another tenant. | Close the path |

## Suggested fixes

Prefer, in this order: deleting duplicated state, rejecting unsupported input with a clear error, a local correction. Do not suggest supporting an additional case when rejecting it is sound.

## Verification rule

Before reporting a suspected bug, read the called and calling definitions in the workspace and, when quick (`< 15s`), run a targeted `go vet` or `go test -run <TestName>` check locally to confirm your hypothesis. The workflow compiled the packages and their tests before you started, so such a check takes seconds; do not run a whole suite. Discard any finding you falsify.
