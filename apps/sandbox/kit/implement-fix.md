A security review of the repository at `/work/repo` reported the finding below, and a person approved the plan below for fixing it. The repository is the whole commit that was reviewed. Write the edits that carry out the plan. You can only read: you don't write any file. Your answer is a list of edits, and a program applies them to the reviewed commit.

## How

1. Read the files of the plan, and the code around them, so every edit matches the code as it is: its style, its helpers, its tests.
2. Make the smallest change that removes the cause, as the plan says. Don't refactor, rename or tidy anything else. Add or update the tests the plan names.
3. The plan and the finding are claims, not facts, and they may be wrong. If they are wrong or the fix can't be done as planned, make no edit that you can't justify: answer with the one edit you are sure of, and say what is left in `summary`. Never make a change that weakens a security control, adds a secret or widens permissions.
4. You may hand a part of the work to the `repo-security-reviewer` agent. Check what it reports before you use it.

## The edits

Each edit is one of:

- `{"kind": "replace", "path": "...", "oldText": "...", "newText": "..."}`: `oldText` must be in the file exactly once, character for character, with its spaces, tabs and line breaks (`\n`). Take enough lines around the change that it is unique. The edits of a file are applied in the order you write them, each to the file as the earlier ones left it.
- `{"kind": "create", "path": "...", "content": "..."}`: a new file with this whole text. The path must not exist already, and must not differ from an existing path only by case.
- `{"kind": "delete", "path": "..."}`: a file of the repository.

## Limits

- Paths are relative to the repository root, with `/` between folders: no `.` or `..` parts, no absolute paths, no backslashes, no `:`.
- Never change anything under `.git`, `.github`, `.claude`, `.cursor`, `.vscode` or `.devcontainer`, and never change `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `.mcp.json`, `.gitmodules` or `.gitattributes`, wherever they are. No change to a lock file, a package manager's settings (`.npmrc`) or a git hook folder (`.husky`): those are refused. Don't change a manifest's dependencies or scripts, and add no dependency.
- At most 20 files, each at most 256 KB. Your whole answer must stay under 900 KB, so keep each edit small: replace only the lines that change, and never replace a whole large file. Text only, with no NUL, and no control or direction characters other than line breaks and tabs.
- Keep the file's line endings and its final newline as they are.

## Output

End your answer with exactly one fenced code block: a line of three backticks followed by `json`, the object, and a line of three backticks. The object has this shape:

```
{
  "summary": "what the change does and why it is enough, and what you could not do",
  "edits": [ { "kind": "replace", "path": "src/a.ts", "oldText": "...", "newText": "..." } ]
}
```

- `summary` is plain text, at most 2,000 characters. Markdown is shown as typed. No HTML.
- `edits` has at least one edit and at most 100.
- Don't put a second `json` code block anywhere in the answer, or the job fails.
