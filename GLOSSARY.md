# torus

torus is a multi-agent coding harness on a pinned engine, and this glossary holds the words its repository uses for the product and for the way it plans, reviews, and executes work. It exists so that specs, skills, and docs mean one thing by each word.

## Language

### What torus is

**torus**:
This project: a multi-agent coding **harness** built on a pinned, unmodified **engine**.
_Avoid_: the agent, the assistant, the npm package of the same name

**harness**:
The layer around the **engine** that owns the **roster**, **delegation**, the terminal interface, and **memory**; torus is one. The Harness of the kagent integration is another system's object and keeps that qualifier.
_Avoid_: framework, bare Harness for the kagent resource

**engine**:
The pi coding agent as torus pins it: the dependency that runs every **session**, replaced only by moving the **engine pin**.
_Avoid_: runtime, binary, the language runtime

**engine pin**:
The exact **engine** version the repository manifest locks; every **launcher** build and image ships it, and only a release moves it.
_Avoid_: the engine version, the dependency

**launcher**:
The torus program itself: it finds or extracts the **payload**, then spawns the **engine**. A released build of it is the binary.
_Avoid_: the CLI, the binary (as a name for the engine)

**payload**:
What a **launcher** build or image carries and extracts into the **runtime**. It is the **extensions**, **agent** files, and **skills** with their installed dependencies.
_Avoid_: bundle, extension pack, the repo

**runtime**:
The directory under the **torus home** that holds the extracted **payload** and its dependency tree.
_Avoid_: the language runtime, the engine

**torus home**:
The user-level directory torus keeps the **runtime**, user configuration, **memory**, and run records in.
_Avoid_: the torus directory, the config dir

**extension**:
A module that adds **tools**, hooks, or commands to the **engine**. torus's own load only after they are added to the repository manifest's extension list. An entry imports non-entry modules and its own directory only; see the entry bar in [docs/reference/extensions.md](docs/reference/extensions.md).
_Avoid_: plugin, add-on

**extension pack**:
The complete set of torus **extensions**, loadable into a stock **engine** as one package.
_Avoid_: the payload, the extension set

**skill**:
A directory following the Agent Skills standard whose instructions teach one procedure. **Agents** load it when a **task** matches its description.
_Avoid_: prompt, command, macro

**discovered skill**:
A **skill** the **engine** finds in a user or project **skill** directory, as opposed to one torus ships.
_Avoid_: imported skill, external skill, host-project skill

**tool**:
A named capability an **extension** registers with the **engine** so the model can call it.
_Avoid_: command, utility, program

**memory**:
Notes a **session** writes for later **sessions**, kept outside the transcript and injected when they bear on the work.
_Avoid_: notes, cache, the transcript

**permission mode**:
How a **session** decides whether a **tool** call needs approval: the default prompt, automode, or bypass.
_Avoid_: mode alone (a persona, keyword, or executor mode is something else)

**sandbox**:
The per-command isolation around an **agent**'s `bash` calls: `off`, `ro` (writes confined to tmp and the scratch root, network denied), or `full` (workspace, tmp, and scratch writes, curated exact-host network allowlist). It wraps `bash` only; in-process **tools** run untouched. A **persona tier** is the default tier an **agent** file's frontmatter ships for its **persona**; it is not a **model tier**.
_Avoid_: jail, container, permission mode (approves calls, the sandbox confines them)

### Sessions and delegation

**session**:
One **engine** conversation with its own transcript and state; a **lead** or a **delegated child**; reachable by peers through the **mesh**.
_Avoid_: conversation, context, chat

**state directory**:
The per-project root where **sessions** keep **specs** (in the `plans` directory), **work ledgers**, todo lists, and logs.
_Avoid_: bare state (a tracker's **state label** or a runtime status is something else)

**lead**:
The **session** that owns work: it delegates, verifies, **lands**, and reports. As a **spec**'s **executor** it names the **session** itself.
_Avoid_: orchestrator, main agent

**delegated child**:
The **session** a **delegation** spawns: an **engine** process with its own transcript that runs one **task** on a **roster** **agent**. It loads the **extensions** children load and cannot call the **tools** that create worktrees.
_Avoid_: child session, subagent, sub-session

**roster**:
The set of **agent** definitions torus parses from its **agent** files: the specialists a **session** can delegate to.
_Avoid_: the team, the agents list

**persona**:
The identity a **session** wears: one per **agent** file, carried into every prompt it sends. Its frontmatter may carry a **sandbox** tier for **delegated children**.
_Avoid_: role, character

**agent**:
One **roster** definition: a **persona**, plus the **model chain** a **delegation** runs it on as a **delegated child**. Not another system's resource of the same name.
_Avoid_: bot, assistant, the model

**delegation**:
One run of an **agent** on a **dispatch**, as a **delegated child** with its own transcript; it joins the **mesh** like any other **session**.
_Avoid_: subtask, call

**dispatch**:
The self-contained **task** text a **delegation** carries, written for an **agent** that sees nothing else. It holds the goal, the files, the constraints, the acceptance, and the QA.
_Avoid_: prompt, instruction, brief

**fanout**:
**Delegations** started in parallel, one per independent **task** or **lens**.
_Avoid_: parallel chain, batch

**pipeline**:
**Delegations** run in sequence, each receiving the previous step's output.
_Avoid_: chain (reserved for model chains)

**model chain**:
The ordered **model tiers** a **delegation** tries, falling to the next when one fails.
_Avoid_: chain alone, pipeline, fallback list

**model tier**:
A named level a **model chain** or **delegation** can start at: primary or fast.
_Avoid_: tier alone (bench difficulty tiers are not models), level

**mesh**:
The per-project registry and per-session Unix sockets by which **sessions** exchange text messages; a **session**'s discoverable peers are the live **sessions** of one project.
_Avoid_: chat, message bus, the **team** (mailboxes and a shared task list are that)

**team**:
A persistent group of **sessions** with mailboxes and one shared task list that survives restarts.
_Avoid_: swarm, fleet, the roster

**handle**:
The short at-prefixed name shown for a live **delegation** or **team** member, typed to steer it.
_Avoid_: alias, tag, label

**wake marker**:
The message a finished **delegation** or background task sends to wake the **session** that waited for it.
_Avoid_: callback, notification

### Deployment gateway

**gateway**:
The deployment-scoped process a `torus gateway` launch runs for one deployed **agent**: it loads the **agent spec**, materializes the **seed**, owns the **channel** poll loop, the **automation** scheduler, and outbound delivery. It is a **launcher** surface like `torus serve`, never an **engine** **session**.
_Avoid_: server, daemon, the serve process

**agent spec**:
The fail-closed boot contract file one deployed **agent** carries: unknown keys abort the boot, and every value resolves through env/data tokens with guarded entries. The **gateway** refuses to start on an invalid one.
_Avoid_: config (reserved for the unified config), manifest

**automation**:
One scheduled job the **gateway** runs from a markdown file: a header naming schedule, delivery, the permitted **tool** list, and model over a prompt body. Fires as a session-free **delegation**, never inside a conversation **session**.
_Avoid_: cron job, trigger (reserved for serve triggers), heartbeat

**channel**:
A messaging surface the **gateway** connects (Telegram first): it applies policy allowlists, routes topics, delivers replies, and carries approval cards.
_Avoid_: transport, integration

**seed**:
Content the **gateway** materializes into the deployed **agent**'s data directory at boot: the workspace on first boot, the **skill** set and docs replaced every boot, reconciled against **agent** edits.
_Avoid_: install, copy, template

**approval gate**:
The session-side check that can **block** a **tool** call until an external approver answers a **channel** card, fail-closed on timeout; pending approvals are denied with a reason after a restart.
_Avoid_: permission prompt, guard (reserved for the guards extension)

**turn queue**:
The FIFO the **gateway** parks inbound messages in while its **engine** **session** runs; each parked message **dispatches** as its own turn when the current one settles.
_Avoid_: backlog, pending queue, message buffer

**turn lane**:
The FIFO key one conversation parks under: account and chat id, plus the forum topic id when present; distinct from the initiative-planning **lane**.
_Avoid_: chat key, conversation bucket

**reply routing**:
The **gateway**'s delivery of a reply to the **channel** chat and forum topic the conversation came from; a **turn queue** notice follows its parked message's source the same way, and only a source that does not resolve falls back to the default target.
_Avoid_: default-target replies, chat mapping

**progress card**:
The **gateway**'s live status message for a running turn: a silent card rendered from **progress** frames and deleted once the final reply is delivered.
_Avoid_: status message, typing indicator, live draft

### Specs and work

**spec**:
The decision-complete work specification an **executor** runs unaided, one artifact in two places: the file in the **session**'s state and the **spec issue** that carries it on the **tracker**. The source of truth for its **tasks** and their state. As an activity the work is still called planning.
_Avoid_: plan (the artifact), blueprint, proposal

**spec stem**:
A **spec** file's name without its extension: the key the **tracker**, the **work ledger**, and the **gate report** share.
_Avoid_: slug, spec id

**session work**:
Work backed by neither a **spec** nor a **task issue**: the directive given in the **session** is its approval, the session todo list is its task structure, and its **work ledger** is the evidence. Its key is the dated slug, shared by nothing outside that ledger, unlike the **spec stem**. It never **publishes** to the **tracker**; when it must become claimable, it graduates to the published-spec route through torus-spec.
_Avoid_: ad-hoc work, slug work, unbound work

**task**:
One unit of work in a **spec**: an implementation with its test, sized for one worker in one run. It is a checkbox row of the **spec** file and, once published, a **task issue** on the **tracker**.
_Avoid_: step, story, issue, item, ticket

**wave**:
An ordered group of **tasks** that verifies together, before the next **wave** starts; its **tasks** **land** one at a time after they verify.
_Avoid_: phase, stage, milestone

**blocking edge**:
A `Blocked by:` line on a **task** naming the **tasks** that must close before it. It adds to **wave** order and never overrides it.
_Avoid_: depends on, prerequisite

**final verification wave**:
The last **wave** of every **spec**: **spec**-compliance review, stopping-condition QA, and ideal-state fidelity. Its **tasks** are never published as **task issues**.
_Avoid_: QA phase, sign-off

**executor**:
Who runs a **task**: the **lead**, a **builder**, or a **fanout** of **builders**.
_Avoid_: assignee, owner, worker

**builder**:
A **roster** **agent** that implements one self-contained **task** in its own worktree and commits there.
_Avoid_: worker, implementer, subagent

**IS row**:
A line of a **spec**'s ideal-state table naming one property of the done state for one kind of user.
_Avoid_: requirement, acceptance criterion

**GAP row**:
A line of a **spec**'s table naming one difference between today and the ideal state. Every **task** closes at least one.
_Avoid_: gap (a **task** closed incomplete), problem

**owner-decision**:
A **spec** question only the repository's owner can settle: irreversible, public-surface, dependency, schema, budget, scale, or audience choices.
_Avoid_: decision alone, open question

**Seams**:
The interfaces a **task**'s tests are written against, agreed at planning time. They are carried verbatim into **dispatches** and **task issues**.
_Avoid_: contract, interface spec

**spec coordinates**:
The **wave** and **task** numbers, **spec stem**, **IS row** and **GAP row** references, and **work ledger** paths that coordination needs. They stay out of commits, comments, and branch names.
_Avoid_: metadata, spec info

**work ledger**:
The append-only record of typed evidence rows for one **spec**, or for **session work** under its dated slug. Its rows cover each done **task**, **verdict**, blocker, **wave gate**, note, convergence, and completion.
_Avoid_: journal, log, bare ledger

**work block**:
The text the work **tools** inject into every turn of a **session** with active work: a bound **spec**'s path, progress, and **frontier**'s **tasks**; a bound **task issue**'s **frontier** snapshot; or **session work**'s slug, objective, and todo-list pointer; and in every case the **work ledger**'s last rows.
_Avoid_: context block, status line

**integration branch**:
The branch a **spec**'s waves merge into: main by default, or the branch the **spec**'s `Integration:` line (or the user's execute directive) names. Every **land** targets it, and the **wave gate** runs on the checkout that holds it.
_Avoid_: landing branch, target branch

**land**:
To merge a verified **task**'s branch into the **integration branch** as one commit.
_Avoid_: deploy, release, push

### Review

**lens**:
One independent review pass over a change-set or a **spec**, returning a **verdict**. A fresh **agent** runs it against one checklist.
_Avoid_: reviewer and critic (the agents), check

**verdict**:
A **lens**'s result: OKAY or REJECT with numbered **findings**; also the **review gate**'s final GATE PASS or GATE BLOCKED, recorded on the run record.
_Avoid_: result, judgment; not a bench label

**finding**:
One numbered **lens** observation with a severity (Blocker, Major, or Nit), a location, a fix, and a stable ID.
_Avoid_: issue, comment, remark

**round**:
One **dispatch** of every **lens** over one version of the target. A **round** is clean when every **lens** ran and no Blocker or Major is unsettled. In a **grilling**, one numbered batch of questions.
_Avoid_: pass, iteration

**cap**:
The hard limit on review **rounds**; what remains after it is named accepted trade-offs.
_Avoid_: budget, limit

**converge**:
To pass a **review gate**: a green mechanical pass (the deterministic checks a **spec** or change-set must pass) and one clean **round** of every **lens** on the same text.
_Avoid_: pass, close

**review gate**:
The pass of fresh **lenses** over a saved **spec** before approval, ending in a **gate report**.
_Avoid_: gate alone, peer review

**gate report**:
The record of a **review gate**: each **lens**'s **verdict** per **round**, the dispositions, the trade-offs, and GATE PASS or GATE BLOCKED.
_Avoid_: report alone, review notes

**wave gate**:
The verification command run on the **integration branch** after a **wave**'s **tasks** **land**, recorded with its exit code.
_Avoid_: gate alone, CI

**findings triage**:
The author **session**'s answer to each **finding**: FIX, CONTEST, ESCALATE, or DECLINE.
_Avoid_: triage alone, resolution

**issue triage**:
Sorting a raw issue or external pull request into one **state label** and one category **label**.
_Avoid_: triage alone, grooming

**grilling**:
An interview that fleshes out a request in **rounds**: each **round** asks every question whose prerequisites are settled, numbered and with a recommended answer. The interviewer never answers their own questions.
_Avoid_: interrogation, Q&A

**retro**:
The review a **session** runs after a **spec** completes: it reads the **work ledger** and the **gate report** and proposes checks, standards, or steering edits, or the removal of a rule or check the incident proved harmful, each citing its rows, and lands none of them; a proposal it cannot land goes to the **tracker** at the user's word.
_Avoid_: retrospective, post-mortem, reflection (the dreamer's work)

### Initiatives

**initiative**:
The committed file holding one initiative's **items**, **lanes**, and **decision log**, at the configured path (default `docs/initiatives/<slug>.md`) in the **host repository**.
_Avoid_: roadmap (retired), plan of record, project plan

**item**:
One row of an **initiative**: an outcome sized as one **spec** run, or a **decision item**.
_Avoid_: task, epic, feature

**decision item**:
An **initiative** **item** marked as a decision by its Kind line: a question a **session** resolves by the procedure its Type line names into a **decision log** row, never by a **spec** run.
_Avoid_: spike, decision task, research item

**lane**:
One of an **initiative**'s sequencing rows, Now, Next, or Later; every open **item** sits in exactly one.
_Avoid_: stage, column, phase

**decision log**:
An **initiative**'s append-only list of decisions with dates; a superseded decision gets a new row, never an edit.
_Avoid_: changelog, the ADRs

**stamp**:
A line in a **spec**'s Destination tying it to its **tracker** surface: an **Initiative** **stamp** names the **initiative** file and its **items**, a **task stamp** the **spec stem** and **task** id.
_Avoid_: reference, link, tag

### Tracker

**tracker**:
The **host repository**'s issue tracker as torus uses it, on GitHub or local markdown, the backend for the workflow's artifacts and a **claim** surface. It holds a projection of **specs** and **initiatives**.
_Avoid_: the board, the backlog

**host repository**:
The repository whose **tracker** torus **publishes** to and whose conventions its **sessions** follow.
_Avoid_: the project (when it means the repository), the target

**task issue**:
The **tracker** issue that carries one **task** of a **spec**. Its body holds the **task**'s contract lines, the files and references it names included.
_Avoid_: ticket, card, story

**decision issue**:
The **tracker** issue projected from one **item** of an **initiative** under the **initiative issue**, whose resolution is a new row of the **initiative**'s **decision log**. It is never **pickup** work.
_Avoid_: spike, decision task, decision ticket

**label**:
A **tracker** label from torus's vocabulary, in groups: kind (what a torus-created issue is), execution (how a **task issue** stands), state (where an issue sits in triage), category (what sort of work it is), and decision (which kind of decision it is). The **host repository** may rename each role.
_Avoid_: tag, badge

**kind label**:
The **label** saying what a torus-created issue is: a **spec issue** or a **task issue**. A **decision issue** wears the decision group's **labels** instead.
_Avoid_: type, category

**state label**:
The **label** saying where an issue sits in **issue triage**, in the **host repository**'s own names.
_Avoid_: status

**frontier**:
The open, unclaimed, unblocked **tasks** of published **specs** and **initiative** projections, listed in **wave** order. A line carries the reference, the **task** id, and the title, and no **label**. The same word for a **spec** bound to a **session**: its open **tasks**, in the earliest **wave** with open work, whose **blocking edges** name only closed **tasks**. The **work block** names them `Next`, then `Frontier`.
_Avoid_: queue, ready list

**claim**:
Taking a **task issue** by becoming its assignee. No **label** marks it.
_Avoid_: assign, allocation

**pickup**:
Taking work from the **tracker** as a **session**'s own. Interactive, the **session** re-plans the claimed **task issue**; unattended, it implements the **task** from its body.
_Avoid_: claim (the act that precedes it), grab

**gap**:
A **task** closed incomplete after the escalation ladder: its row is ticked with a blocked-by reason and its **task issue** stays open with the gap **label**. It stays off the **frontier**, blocks nothing, and waits for a human to decide what follows.
_Avoid_: blocked (the superseded label name), deferred, GAP row

**sync**:
Pushing a **spec**'s checkbox state onto its **task issues**. It closes done **tasks** with a dated Done line and marks **gaps** with their reason.
_Avoid_: update, publish, close

**publish**:
Creating or updating a **spec**'s or **initiative**'s projection on the **tracker**; opted into after approval, never automatic.
_Avoid_: release, ship, sync, post

**agent brief**:
The structured comment posted on an issue or pull request when it becomes ready-for-agent. It says what to do, with the evidence behind it.
_Avoid_: brief alone (a handoff, research, or initiative brief is something else)

**scope bar**:
The **host repository**'s statement of what it accepts and rejects; every scope rejection in **issue triage** cites it.
_Avoid_: policy, charter

**out-of-scope knowledge base**:
The **host repository**'s directory of records of rejected feature requests, each citing the **scope bar** clause that rejected it.
_Avoid_: wiki, archive, the KB alone

### Domain docs

**ADR**:
A one-decision record of a hard-to-reverse, surprising, deliberate choice: the context, the decision, and why. A changed decision gets a new record, never an edit.
_Avoid_: design doc, RFC, decision log

**three-condition bar**:
The test an **ADR** must pass: hard to reverse, surprising without context, and the result of a real trade-off.
_Avoid_: bar alone, criteria
