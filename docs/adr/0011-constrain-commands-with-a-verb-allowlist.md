# Constrain commands with a verb allowlist

Any future auto-allow feature for path-confined commands starts from a positive verb allowlist that is default closed, not from operand confinement. The decision exists because a command's effect is bounded by what its verbs can do, and operand analysis says nothing about that. The shipped instance is the scratch-confined fast path in `extensions/automode-policy/policy.ts`: an allowlisted file-verb set, per-segment confinement to the scratch root, and the rejections this decision makes structural. The adjacent surfaces are the guards extension (`extensions/guards`), which blocks whole command shapes outright, and the automode trust profiles (`extensions/automode-policy/config.ts`), whose deny floor layers ahead of any allow path; an auto-allow for confined commands would slot between them.

## Considered Options

- **A default-closed verb allowlist with per-segment confinement** (chosen): only allowlisted verbs run, every shell segment independently proves its operands sit under the confined root, and a new verb earns its place with a confinement proof of its own.
- **Operand confinement alone** (allow the verb, confine the operands to the sandbox directory): rejected because it cannot bound effect:
  - A confined interpreter executes anything: `sh $S/run.sh` runs whatever the sandbox wrote earlier, and the operand sits inside the root the whole time.
  - A second segment escapes while the first complies: `rm -rf .git && touch $S/x` destroys the repository and still touches an allowed path, so confinement has to hold per segment, not per command.
  - Wrappers turn file content into operands: `xargs` reads words out of a file inside the root and turns them into a command line the operand scan never sees.
  - The verb slot itself smuggles the verb: a scratch-rooted spelling there (`$S/cat`) classifies as a confined operand, dodges the outside-operand rejection that catches `/bin/cat`, and executes whatever the agent earlier wrote to that path, so the verb slot must hold a bare name.
  - Redirects exfiltrate through the target, not the operands: bash attaches the word after `<` or `>` to the redirection (`>cat $S/x` executes the scratch file; `cat $S/a >cp $S/b` writes `./cp` in the working directory), so the scanned verb is not the executed one and a raw redirect rejects outright.

## Consequences

A confined-command allowlist is maintained per verb, and a new verb lands only with its confinement proof: a statement of what the verb executes, where its effects land, and which wrappers and redirections could move them. The trade-off is friction for novel commands, which stay judged until someone proves them; that friction is accepted, because effect bounding beats operand bounding wherever the two disagree.
