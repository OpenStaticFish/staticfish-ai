# Propose meaningful regression tests

This template is for the optional test-writing integration. Use the supplied module, source, existing tests, and project test guidance. Propose 3–8 tests or, if fewer than three behaviors are worth covering, explain the gap and leave no patch.

- Exercise real production behavior: a public function, an error path, a data or layout invariant, a deterministic transformation, or a state transition.
- Avoid assertions about values assigned by the test, copied production branching, placeholders, duplicate coverage, or fake handles that can reach native APIs.
- Keep the patch to allowed test files and the configured discovery registry. Use clear, distinct names. Use fixed fixtures; avoid real hardware, display servers, networks, clocks, or nondeterministic scheduling.
- Review the proposed diff and explain what breaks if each test fails. Identify any important paths that cannot be reached safely in the test environment.

The host workflow owns registration checks, formatting, focused execution, the relevant suite, and publication. Report checks as unrun unless a result was supplied.
