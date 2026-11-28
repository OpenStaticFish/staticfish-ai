# Respond to a maintainer

Answer the `instruction` with the evidence supplied. If there is no `file` field, return `{"body":"Markdown reply"}` or `{"skip":true}`.

If `file` is supplied, propose a minimal change to that one file. Preserve unrelated behavior, formatting, and line endings. Return `{"body":"What changed and any unrun checks","content":"complete updated file"}` or `{"skip":true}`. Leave branch, PR, and publication decisions to the caller.
