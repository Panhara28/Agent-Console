A security review of the repository at `/work/repo` reported the finding below. The repository is the whole commit that was reviewed. Decide whether the finding is really exploitable in this codebase, and explain why.

## How

1. Read the code the finding points to. Treat the finding as a claim to check, not as a fact: it may be wrong, partly wrong or about code that can't be reached.
2. Follow the data from where an attacker controls it to where the problem is. Look for what stops the attack on the way: validation, authentication, access checks, configuration, framework defaults, the deployment files.
3. Look for what makes it worse too: other callers, other routes, other places with the same mistake.
4. You may hand a part of the work to the `repo-security-reviewer` agent. Check what it reports before you use it.

## The verdict

- `yes`: you can describe the steps an attacker takes, from the code, and nothing on the way stops them.
- `no`: something in the code stops the attack, or the code can't be reached. Name it.
- `unsure`: the answer depends on something outside the repository, such as configuration or infrastructure you can't see. Say what.

Don't answer `yes` for a risk you can't trace through the code, and don't answer `no` just because the finding's wording is weak.

## Output

End your answer with exactly one fenced code block: a line of three backticks followed by `json`, the object, and a line of three backticks. The object has this shape:

```
{
  "exploitable": "yes" | "no" | "unsure",
  "text": "the explanation"
}
```

- `text` is plain text, at most 12,000 characters: the path an attacker takes (or what stops them), the files and lines that matter, and what you could not check. Markdown is shown as typed. No HTML.
- Don't put a second `json` code block anywhere in the answer, or the job fails.
