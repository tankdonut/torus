# Changelog

## [0.29.0](https://github.com/tankdonut/torus/compare/v0.28.0...v0.29.0) (2027-01-02)


### Features

* **delegation:** per-job tool allowlist through runDelegation ([7186a0f](https://github.com/tankdonut/torus/commit/7186a0f5d64ada83fc78a5d2d56e9db36230174a))
* **deploy:** compose example for a gateway agent deployment ([a6c03b5](https://github.com/tankdonut/torus/commit/a6c03b56a72f4a6edc50f38bd2a8ae92f31eab93))
* **deps:** Update engine to v1.12.0 ([#252](https://github.com/tankdonut/torus/issues/252)) ([9613d49](https://github.com/tankdonut/torus/commit/9613d49eeae2492bcc2413938f4e3a4e6264654a))
* **extensions/gateway-agent:** in-session bridge for gateway channel injection ([b0c6919](https://github.com/tankdonut/torus/commit/b0c69190d33499c8df56f5832be0db34ff291438))
* **extensions/gateway-agent:** progress and typing frame emission from engine events ([62106fd](https://github.com/tankdonut/torus/commit/62106fdb84fcc6741d3438781c60f3afa8c929b5))
* **extensions/gateway-agent:** tool-call approval gate over the bridge ([9137016](https://github.com/tankdonut/torus/commit/9137016e1184d0103599a3754da3585858ee9310))
* **extensions/gateway:** automation job parser over shared frontmatter ([e625a5d](https://github.com/tankdonut/torus/commit/e625a5d9139b7fae51073bdc6181e370397ce19d))
* **extensions/gateway:** automation scheduler with catch-up and failure alerts ([f80a3dd](https://github.com/tankdonut/torus/commit/f80a3dddb11c911f56f9971e6003546c44543966))
* **extensions/gateway:** boot-time content seeding with reconcile ([2535324](https://github.com/tankdonut/torus/commit/25353247e4e10ee6e7ad7294e8628bd2672e91dd))
* **extensions/gateway:** delivery sends return message refs with deleteMessage ([5fa269e](https://github.com/tankdonut/torus/commit/5fa269e4df0ee130e364aca4bb8f613b85e56b85))
* **extensions/gateway:** fail-closed agent spec loader ([73ee78a](https://github.com/tankdonut/torus/commit/73ee78a65883f42368c96790f9c442a2984f05df))
* **extensions/gateway:** inline buttons with callback transport ([f622333](https://github.com/tankdonut/torus/commit/f622333bc24bcd4de29ad67b2938589b5b7a69a7))
* **extensions/gateway:** native /new, /reset, and /status commands with a fresh-session restart ([f5ed87b](https://github.com/tankdonut/torus/commit/f5ed87b4d670efdad2af6c85cc0a74b472f84998))
* **extensions/gateway:** per-agent agent-dir config writer ([0592c37](https://github.com/tankdonut/torus/commit/0592c37cd22c21ec07ca181e62a8333c03f55ecc))
* **extensions/gateway:** persistent approval store with crash recovery ([6d5c040](https://github.com/tankdonut/torus/commit/6d5c0409c6cb82ae671b113cb403917355b174e1))
* **extensions/gateway:** progress card lifecycle over streaming progress frames ([cc327c4](https://github.com/tankdonut/torus/commit/cc327c4e67a56021ec0bb11a841710e07effad3c))
* **extensions/gateway:** replies and queued notices route to their source chat ([ab3a943](https://github.com/tankdonut/torus/commit/ab3a943b0870d0b576b452f385f4d0887f7ae77c))
* **extensions/gateway:** session supervisor respawns a dead engine child with backoff ([f20d0b6](https://github.com/tankdonut/torus/commit/f20d0b67247cd83b580b65d1c6242d005941b2b6))
* **extensions/gateway:** spec-driven models.json with credential gating ([c2c46a2](https://github.com/tankdonut/torus/commit/c2c46a293ce367c2a9cd09b5d5f869b548457c46))
* **extensions/gateway:** streaming section in the agent spec with off|progress modes ([4fbf549](https://github.com/tankdonut/torus/commit/4fbf549871bcab5dec9239f3ac7a5cd112a39ded))
* **extensions/gateway:** structured inject source and progress, media, react bridge frames ([f2bad97](https://github.com/tankdonut/torus/commit/f2bad9711e41def54f996ad6dcd1023c521edf70))
* **extensions/gateway:** telegram delivery sink for automation and replies ([f091448](https://github.com/tankdonut/torus/commit/f0914482865f23f8531c6e96688a57ee88809df7))
* **extensions/gateway:** telegram poller with policy and topic routing ([b2ce8ce](https://github.com/tankdonut/torus/commit/b2ce8ced93c72af07657181e6dfbcd0d37a3732e))
* **extensions/gateway:** turn queue parks mid-run inbound messages with a queued notice ([64cd358](https://github.com/tankdonut/torus/commit/64cd3584ca29bb9ec526f10b62a8519a755b8471))
* **extensions/mesh:** deliver peer messages under a consistent from header ([8f5b478](https://github.com/tankdonut/torus/commit/8f5b47851a3b45c8b39aa3c6b4b66b5d7939a80b))
* **extensions/mesh:** refresh the peer record title on settle ([3ca4b8d](https://github.com/tankdonut/torus/commit/3ca4b8dfbc036476206c875cd7eafa4491aea2ca))
* **extensions/workspace-memory:** workspace docs and journal search tool ([dc160f7](https://github.com/tankdonut/torus/commit/dc160f7b29c3dff85ecb8f9169fc119b4556b814))
* **extensions/worktrees:** fast-forward worktree merges when possible ([57a258d](https://github.com/tankdonut/torus/commit/57a258d5d2d177765bcadee0cc0ebbac2014b39c))
* **gateway:** image healthcheck with bounded drain budget ([3f1c677](https://github.com/tankdonut/torus/commit/3f1c6776c6daf879225b108c7825cee86f4a06cf))
* **gateway:** session resume across gateway restarts ([39bdfdb](https://github.com/tankdonut/torus/commit/39bdfdbe4e7aff1b37a13b81350b329adc02e611))
* **gateway:** torus gateway launcher subcommand with fail-loud boot ([3f71012](https://github.com/tankdonut/torus/commit/3f71012822b4021d1ac8a28970756606860f3be3))
* **runtime:** image entrypoint wrapper drops root to a declared uid ([12bf3df](https://github.com/tankdonut/torus/commit/12bf3dfdbbc7ee2aa3275fb87551274309338e38))
* **skills:** journal F-row evidence before completion and record host-gated QA legs ([a47c63c](https://github.com/tankdonut/torus/commit/a47c63c0e7dfe2734c8b71cef79f35ae22210fd5))
* **skills:** pin shared-checkout landing and mutation isolation in git-ops and lens-review ([5a1b9d8](https://github.com/tankdonut/torus/commit/5a1b9d8447988a2428d1cbdd35084b596cefc976))


### Bug Fixes

* **container:** run the image launcher under node and add the compose boot smoke ([dda6e39](https://github.com/tankdonut/torus/commit/dda6e39cce78dbdbcbcc5e9ace9ba89b17f2926c))
* **deps:** update fontsource monorepo to v6 ([ce5e0c0](https://github.com/tankdonut/torus/commit/ce5e0c0df56be1c6bee2ba7137fce67c274b62ec))
* **extensions/gateway:** drop callback buttons whose callback_data exceeds 64 bytes ([793669e](https://github.com/tankdonut/torus/commit/793669e2fa028febada9d02d06d423862333d211))
* **extensions/hashline:** keep column-0 replacement blocks at the submitted indent ([41c0cd0](https://github.com/tankdonut/torus/commit/41c0cd016ea26324ea96493079f782247a14926b))
* **gateway:** wire inbound inject route and harden boot edges ([bb2741f](https://github.com/tankdonut/torus/commit/bb2741fb82dc2375a6da418218061dda58f171bd))
* **gateway:** write models.json at boot for declared compatible providers ([4e76e6f](https://github.com/tankdonut/torus/commit/4e76e6f8337169b0ccf24327a713b52acc694564))
* land the retro follow-ups (compose smoke, approvals loudness, harness env exemption, skill clauses) ([2d0329f](https://github.com/tankdonut/torus/commit/2d0329fe9df12a8284bd03c922f8e7ae29a07388))
* namespace the gateway deployment env values under GATEWAY_ ([0f64130](https://github.com/tankdonut/torus/commit/0f64130a39e3318ffe2a932bf1c8dba52158d7f2))
* **runtime:** resolve subcommand modules from the payload root in compiled bundles ([2c6952e](https://github.com/tankdonut/torus/commit/2c6952ef409079328bc4d4f731f404e0614279df))
* **runtime:** skip module hooks and re-exec on runtimes without registerHooks ([147a928](https://github.com/tankdonut/torus/commit/147a928538d69d49771add7972d557873d59e207))
* **tests:** move container-suite runner inputs to the CI_ namespace ([5846d65](https://github.com/tankdonut/torus/commit/5846d656d2dbb6316cede91839c48c60df311162))

## [0.28.0](https://github.com/tankdonut/torus/compare/v0.27.0...v0.28.0) (2026-12-31)


### Features

* add torus --flash for fast-tier-only sessions ([531200e](https://github.com/tankdonut/torus/commit/531200e32f300c044d1a1f034391ee9757eca5e7))
* **agents/leader:** treat an answered scope question as approval to implement ([5336588](https://github.com/tankdonut/torus/commit/533658865e314be3147893f3f0de4f8d1e54d2af))
* **agents:** builder, looker, and librarian adopt the heading skeleton with status tokens ([12e22b0](https://github.com/tankdonut/torus/commit/12e22b0578abb9cf505e7b60ca546f5dc0019dc2))
* **agents:** critic and reviewer end with the VERDICT: token and heading skeleton ([15c5e32](https://github.com/tankdonut/torus/commit/15c5e325a8aeaa3c18d0df94dc37a8e3506be308))
* **agents:** critic and reviewer gain the torus_verdict grant with its condition of use ([ceaa4ee](https://github.com/tankdonut/torus/commit/ceaa4eec7e8bb84e1e356e1f1e8433f14c419400))
* **agents:** explorer reports findings in the fixed heading skeleton ([d05ca66](https://github.com/tankdonut/torus/commit/d05ca66d7399decab1c6922a1de26c305f4f564b))
* **agents:** grant codemode to builder, explorer, and librarian ([df3e093](https://github.com/tankdonut/torus/commit/df3e09356526ff235337860a9cee7629dcda575d))
* **agents:** leader dispatches carry the dispatch anatomy and handoff rules ([9c8b2ea](https://github.com/tankdonut/torus/commit/9c8b2ea552e4f4cb62df8a7ccc60dbf12d186809))
* **agents:** ship default sandbox tiers on the roster ([bfc2537](https://github.com/tankdonut/torus/commit/bfc25372f77ee0fea75897574a3d6a414836a33a))
* **auto:** the gate stage resolves from the conductor's recorded verdict ([2082c3c](https://github.com/tankdonut/torus/commit/2082c3c5c9249d722d94f33e450656b2d8add2af))
* **deps:** Update engine to v1.11.0 ([#234](https://github.com/tankdonut/torus/issues/234)) ([57ae4e1](https://github.com/tankdonut/torus/commit/57ae4e1eca120f06161db546bf0f7a53c3a2ef0e))
* **extensions/browser:** show provider with model in fleet detail headers ([b4818a3](https://github.com/tankdonut/torus/commit/b4818a3bd524df534c0f1d705ffc8769efd1cc18))
* **extensions/mesh:** exactly-once idle and exit notices for subscribed peers ([df3f88e](https://github.com/tankdonut/torus/commit/df3f88e05fb29860157a3d4f28ac406fd35ecf63))
* **extensions/mesh:** peer discovery and sending tools over the session mesh ([6a0a8a9](https://github.com/tankdonut/torus/commit/6a0a8a93aa6a71905945114b732c43827cf74044))
* **extensions/mesh:** per-session Unix-socket listener delivering inbound peer messages ([c56ab97](https://github.com/tankdonut/torus/commit/c56ab97c94c8411e6873dadbbd213b8752564d4c))
* **extensions/work:** bind session work as a third backing beside spec and issue ([a25d355](https://github.com/tankdonut/torus/commit/a25d3555c32323a01de643b220934ab53c077c3b))
* **extensions:** CONTEXT_POLICY bans emitting harness-reserved marker shapes ([c4a46ed](https://github.com/tankdonut/torus/commit/c4a46ed40873a02bc536d507dc110f178469da6c))
* **extensions:** engine children join the session mesh with spawn-flavor peer kinds ([7a9e98e](https://github.com/tankdonut/torus/commit/7a9e98e427a665456ccd310a70d6e5eb87d413bd))
* **extensions:** shared secret helpers plus mesh state and protocol foundation ([725aa87](https://github.com/tankdonut/torus/commit/725aa87a4ec99cf06316864b65971a8cf70fb10f))
* **extensions:** ship an information-hygiene directive on every session system prompt ([50a1577](https://github.com/tankdonut/torus/commit/50a1577e86a8b72145657e2551cd3d5b1e800236))
* **extensions:** thread the roster persona name to engine children as TORUS_AGENT ([294bbc8](https://github.com/tankdonut/torus/commit/294bbc850b648b0d16ab10e45158fd847c321b9f))
* **extensions:** torus_verdict records run verdicts on the run record ([5f5f29d](https://github.com/tankdonut/torus/commit/5f5f29d8ad410b03e790ede7f89cd0a93f1a5a0f))
* **personas:** parse a sandbox frontmatter key on roster agents ([b1dd29a](https://github.com/tankdonut/torus/commit/b1dd29ab1d0586ccc4eed020ba4e2593bf9d9e21))
* **runtime:** torus message verb injecting text into a live mesh peer from any terminal ([682e3b8](https://github.com/tankdonut/torus/commit/682e3b85b373124b044d1b87ff1c645322e3dccd))
* **sandbox:** add a read-only ro tier to the sandbox ([c005ffe](https://github.com/tankdonut/torus/commit/c005ffec81e878b0f2dff7d32b8368c6bde213c7))
* **sandbox:** deny-read personal directories in the isolating tiers ([68617ec](https://github.com/tankdonut/torus/commit/68617ec33b4a57307744bfaee3363bb93f0cea96))
* **sandbox:** resolve the persona's sandbox tier from TORUS_AGENT into the mode ladder ([fc81865](https://github.com/tankdonut/torus/commit/fc81865c306c2c7130f83e9a7ad9c7e0e4720686))
* **scripts:** accept a --tools whitelist in the overhead bench ([601bb7b](https://github.com/tankdonut/torus/commit/601bb7b9af074360fd22a5b3b14f24d080ca7e0b))
* **skills:** torus-execute lands on a named integration branch ([947bdf6](https://github.com/tankdonut/torus/commit/947bdf6dbcf8e9113d91d3d8dc5aec343293d70b))


### Bug Fixes

* accept --flash=&lt;value&gt; on direct engine runs and document the flag's value semantics ([9e59592](https://github.com/tankdonut/torus/commit/9e5959229bb510c44b20e737c0151c594b1042f9))
* **agents:** dreamer Output template must carry the ENTRY: colon its parser requires ([4e9e15b](https://github.com/tankdonut/torus/commit/4e9e15b3fb8532ccac097c9e9f7eb317b007bb5b))
* **ci:** scrub every TORUS_ variable in the pre-commit hook ([27321d2](https://github.com/tankdonut/torus/commit/27321d22f9c6333cd68a3506d36a3d771338df28))
* close three memory-mined product gaps (merge cleanup, memory dedup, env scrubs) ([86f2c47](https://github.com/tankdonut/torus/commit/86f2c4707c941ae22dfa9726e54353078d4bfe6d))
* **deps:** bump ws to 8.23.4 ([947e48b](https://github.com/tankdonut/torus/commit/947e48b7246f31d8aa10f8a1ee37e0d87f44873f))
* **deps:** override node-forge to ^1.5.0 ([92f6c6f](https://github.com/tankdonut/torus/commit/92f6c6f0ef73479b3c0c794c58180159cfc806ba))
* **extensions/browser:** render every child tool call with a readable header ([552123d](https://github.com/tankdonut/torus/commit/552123d08ce1c8ec3fbfcd7174f7874d48b302ca))
* **extensions/team:** display a whitespace-only member model pin as the default ([073acae](https://github.com/tankdonut/torus/commit/073acaed749261098282962b91f6606360ef1b95))
* **extensions/team:** refuse member models outside the available models before any spawn ([dd56662](https://github.com/tankdonut/torus/commit/dd56662d9e5278d11fb668b493d73622b59d5c9a))
* **extensions/team:** treat an empty member model as unset, not a refusal ([5f630c8](https://github.com/tankdonut/torus/commit/5f630c8cf444f43cde9b512fa7211e90889eb65e))
* **extensions/verdict:** create the record's parent directory before the append ([53515aa](https://github.com/tankdonut/torus/commit/53515aa713bf5f8ecb26075a90395f30b034f7d8))
* **extensions/work:** count task-done rows as task sources and record abandonments ([d1efab9](https://github.com/tankdonut/torus/commit/d1efab91e87c3d9291024b3adb125b22371a2398))
* **extensions:** quote the matched region in the dispatch tool warning ([e94729b](https://github.com/tankdonut/torus/commit/e94729b8c9c4e80c3acc15474515afa3146d5bd9))
* **extensions:** verdict tool coverage and record append hygiene ([36a3794](https://github.com/tankdonut/torus/commit/36a3794a6ebc04c519c313c55185db9c32675900))
* keep the persona output skeleton after a torus_verdict call ([902a6b6](https://github.com/tankdonut/torus/commit/902a6b670d7e372890d9df6042e37824c30fba2d))
* land mined gap batch 2 (persona anchor, symlink-safe writes, grant audit, wave lint) ([9a8b100](https://github.com/tankdonut/torus/commit/9a8b1009386d22392527bd74ba91c147c9b010dd))
* move every toolchain pin with its Renovate update ([634e2bc](https://github.com/tankdonut/torus/commit/634e2bcb34dfb04463999ce971f400513789f672))
* **sandbox:** dedup read-deny entries after ~ expansion and pin off-clears across layers ([0f72fe2](https://github.com/tankdonut/torus/commit/0f72fe209d840163849a47ca58179840ca82f17a))
* **sandbox:** name no chip source when ci supplies the mode ([3d7da15](https://github.com/tankdonut/torus/commit/3d7da15abdc8b7eb8baaae94b0fc33055f4526f5))
* scope the mesh sweep per project and cap bursts per listener ([3ffeb76](https://github.com/tankdonut/torus/commit/3ffeb76ed36f7220003f3efd4f1167e7f7afa46e))
* **site:** restore agent settings and the capture session on signals ([493b671](https://github.com/tankdonut/torus/commit/493b671cfe580f329ba4efd1f12f11bbbdb1ba5c))
* **skills:** spec Change: lines prefer observable behavior over adjectives ([ee9a285](https://github.com/tankdonut/torus/commit/ee9a2855d67c9415778d6536a44843014ad6f93a))
* **tests:** scrub every ambient TORUS_ variable at the suite hook ([741f9be](https://github.com/tankdonut/torus/commit/741f9bed4060425104e903e2e639d948d767b70d))

## [0.27.0](https://github.com/tankdonut/torus/compare/v0.26.0...v0.27.0) (2026-12-26)


### Features

* **adapters/kagent:** clone the configured repository into the workspace ([82f21c5](https://github.com/tankdonut/torus/commit/82f21c5af187385c24008b763f5e26f755f57f36))
* add the toolchain extension behind the TORUS_TOOLCHAIN knob ([1d62d97](https://github.com/tankdonut/torus/commit/1d62d97578ff5dd009371f628f6d3497a0782565))
* add the toolchain resolver module reading .tool-versions ([e228599](https://github.com/tankdonut/torus/commit/e2285995f41c6e3b6f3b4ac53815842f0a7a9848))
* bind the work tools to a tracker task issue ([634fc35](https://github.com/tankdonut/torus/commit/634fc355bb59b31e46bc12e14b5268e3c60991a9))
* **container:** ship gh, the GitHub credential helper, and a tini entrypoint ([0086d6f](https://github.com/tankdonut/torus/commit/0086d6f73f0cd0b6bf371aa3fb850fb93524252e))
* **deploy/helm/torus:** carry the git identity, harness resources, and workspace through values ([dbe4b5f](https://github.com/tankdonut/torus/commit/dbe4b5f58443d90e51ae7276844838bb81aebde2))
* **deploy/helm/torus:** route the GitHub token through the gateway and name the egress presets ([86645a2](https://github.com/tankdonut/torus/commit/86645a2b861b336f077fe386e275f7fd7f879f8b))
* **extensions/handoff:** the kickoff text leads with its date ([945552f](https://github.com/tankdonut/torus/commit/945552f594cd36c779c3fd3a679aac6b3eb5404c))
* **extensions/roster:** add torus_steer so the lead can steer a running delegation ([439c287](https://github.com/tankdonut/torus/commit/439c287d01f150fdd23d58add3dba0261335c433))
* **extensions/roster:** add torus_stop so the lead can stop a running delegation ([7902843](https://github.com/tankdonut/torus/commit/790284335d09c9886bd38512a5cc62f4e3f6e787))
* **extensions/serve:** the issue_comment recipe re-triages replied-to needs-info issues with a labeler author gate ([ef1c258](https://github.com/tankdonut/torus/commit/ef1c258069fa6ae0c904764b2ae3f5d99db0d08f))
* **extensions/setup:** /setup writes refuse symlinks and report failures at the dialog ([ecb0030](https://github.com/tankdonut/torus/commit/ecb0030f11827e2f5237b3ec3b1f8b8a67fdcd18))
* **extensions/setup:** the work-tree root is earned, not assumed ([380b8ee](https://github.com/tankdonut/torus/commit/380b8eec5fa1952a4238848b1a59046f9a228d42))
* **extensions/tracker:** roadmap lint refuses completed-with-fog maps and unwired research decisions ([c839cfb](https://github.com/tankdonut/torus/commit/c839cfbe5bc1bffda1d14f2eb566950d92867776))
* **extensions/tracker:** state refuses conflicting issues by default behind --force ([690d68e](https://github.com/tankdonut/torus/commit/690d68e746b0904533fb13aa7f503c1205e35c60))
* **extensions/tracker:** the attention verb lists the issue-triage buckets ([16cda7e](https://github.com/tankdonut/torus/commit/16cda7ec0557e7b2e4318e1aa3d9ef2a7576cfb6))
* **extensions/work:** work_complete hints at a retro on blocked or rejected ledgers ([ad6306e](https://github.com/tankdonut/torus/commit/ad6306e8f0f807f57e7384ac38e84918a188b7ec))
* **extensions/work:** work_note carries declined follow-ups on verified and task-done rows ([b781eef](https://github.com/tankdonut/torus/commit/b781eeff577d280ac9bd639141c3c501bbffac38))
* **extensions:** add the setup command's confirmed writes, scope draft, and session hand-off ([cd872e9](https://github.com/tankdonut/torus/commit/cd872e9ee86e808d8b6c56a3d8051f9a6a252d8f))
* **extensions:** add the setup command's repository readiness checks ([26e7e1a](https://github.com/tankdonut/torus/commit/26e7e1a86ca215a1e079c8c4db714d0d0b659af8))
* **extensions:** injected context blocks ride torus-&lt;kind&gt; tags with a standing policy line ([a5bbe8f](https://github.com/tankdonut/torus/commit/a5bbe8f80801e463ed9e60be227040b9c98e7786))
* **extensions:** let delegated children fall back in-session instead of respawning ([1b7c10e](https://github.com/tankdonut/torus/commit/1b7c10e846aa735972cfbaab8737daa409ac0fb3))
* **extensions:** load /setup in every lead session and document repository onboarding ([c15b544](https://github.com/tankdonut/torus/commit/c15b544cc78eeebab989930db9eaf43d7bff5ab9))
* **extensions:** report GitHub readiness and commit identity in /doctor ([f9250ad](https://github.com/tankdonut/torus/commit/f9250adb6fa88fe6ab51dac4ef8ab8a30177e92b))
* install missing toolchains from the seed's pinned plugin sources ([6b3bf30](https://github.com/tankdonut/torus/commit/6b3bf30f5f82dddc47fc821a0c29b801ad929d8f))
* keep workflow artifacts in the repository's docs tree ([1114955](https://github.com/tankdonut/torus/commit/1114955bc48bf8d42d363eb48b2d2b9015431c8a))
* make the artifact locations configurable ([d90c3a8](https://github.com/tankdonut/torus/commit/d90c3a8983a20b4d9c3ef6861a3755ca8e31e21e))
* name the initiative artifact and its skill ([fb76398](https://github.com/tankdonut/torus/commit/fb763986d9a7308a97f24c64473fc345b0c91157))
* name the publishing skill after its verb (torus-publish) ([b45c9d7](https://github.com/tankdonut/torus/commit/b45c9d78ea68fb412861de3cc16f870909c2cc45))
* nudge ticket claims to reference the GitHub issue so it closes on merge ([2bc45c2](https://github.com/tankdonut/torus/commit/2bc45c252c9af5371e44219668f4a585648b4e19))
* pin golang and helm toolchains in .tool-versions with an equality guard ([ce909a2](https://github.com/tankdonut/torus/commit/ce909a2173041c7acc8c075f57c5c764fe1d1717))
* publish Files, References, and Executor in task-issue bodies ([c6e20b7](https://github.com/tankdonut/torus/commit/c6e20b75cf044e922d83aa8beab1f19049a2d31a))
* pull the door-call and summary-view guidance into the PR template and PR Mode ([12f023c](https://github.com/tankdonut/torus/commit/12f023c32adaf5fcfa4221fb5530e92d033a2cc3))
* recommend a default PR template in /setup and point PR bodies at it ([ca950e0](https://github.com/tankdonut/torus/commit/ca950e09baf2d68b2a9d0f1ee835256313506351))
* refuse prose-wall values in published ticket keys ([a7321b2](https://github.com/tankdonut/torus/commit/a7321b21629c1d992e11f7a32992362cf8f229fc))
* rename the spec grammar and the tracker to spec and task ([458fe23](https://github.com/tankdonut/torus/commit/458fe2318dbc5424d8a5970e9dd96ba2be02f015))
* render the initiative map into the tracker's decision issue ([fad0009](https://github.com/tankdonut/torus/commit/fad0009e42efaad398a4759f865f7bec0ac8309e))
* route ad-hoc tracker work through the two entry lanes ([727b9f0](https://github.com/tankdonut/torus/commit/727b9f0576cacc2e2413a650c542711365746ee2))
* run the dev gate inside the image in CI ([fea5e49](https://github.com/tankdonut/torus/commit/fea5e49e0b373357cf404122d7ec855ef9ed1d01))
* seed the image with asdf and the repository's pinned toolchains ([08b7a83](https://github.com/tankdonut/torus/commit/08b7a83ae4b544180a3b4982312451f8e8fe7944))
* **site:** open the landing on a fresh-boot capture ([40e9d72](https://github.com/tankdonut/torus/commit/40e9d72c5722d14d2bf0f965bba4779fa9039531))
* **site:** the skills guide joins the rendered docs ([fc5c420](https://github.com/tankdonut/torus/commit/fc5c4205eac3e3ab9ad66ad34d7f254888ae0e25))
* **skills/torus-prototype:** the prototype procedure the decision vocabulary assumes ([c43a171](https://github.com/tankdonut/torus/commit/c43a171430d6912b0db72bf110c09686fd615c4c))
* **skills/torus-retro:** digest prints declined follow-ups from OKAY and task-done rows ([210d207](https://github.com/tankdonut/torus/commit/210d207eb6c0cc12b96b211d1ff072fae4e1848b))
* state the workflow's six verbs and consolidate the vocabulary ([ff0a340](https://github.com/tankdonut/torus/commit/ff0a340a46038d39545371c2a3932c01a021c5db))
* sweep skills and docs to the spec and task vocabulary ([2d06300](https://github.com/tankdonut/torus/commit/2d06300e3cca9cbd5aca66e419eaf175783ff307))
* **tracker:** refuse private filesystem paths in published text ([af4c395](https://github.com/tankdonut/torus/commit/af4c395a44bfb2da2eb539548964c47d7bfc9f62))


### Bug Fixes

* **adapters/kagent:** start the adapter through the inherited tini ([029637d](https://github.com/tankdonut/torus/commit/029637dddbbd8653a3ef31d1f225855805fc9db2))
* complete the spec and task vocabulary the lens round found ([43d071d](https://github.com/tankdonut/torus/commit/43d071df9156f49d7b0764392f127e9cfd73ff28))
* **deps:** clear the parse5 advisory and allowlist the domutils 4-only set ([fdcd8fc](https://github.com/tankdonut/torus/commit/fdcd8fcd3fddce63cea6dc4c6adf718f2bcffead))
* **deps:** update dependency @anthropic-ai/sandbox-runtime to v0.0.84 ([#222](https://github.com/tankdonut/torus/issues/222)) ([59cbce6](https://github.com/tankdonut/torus/commit/59cbce6f407283e50cb72cbe4ccd44b613f8b916))
* **deps:** update dependency pi-web-access to ^0.49.0 ([#203](https://github.com/tankdonut/torus/issues/203)) ([d45611a](https://github.com/tankdonut/torus/commit/d45611ab4f0a4add990b51042d6c9a9a5cb87efa))
* **extensions/fsutil:** containment fails closed on broken links and judges dotted names precisely ([c850fad](https://github.com/tankdonut/torus/commit/c850fadf2f079a3912ec161285aa1f889d27fea2))
* **extensions/fsutil:** splitList drops whitespace-only entries again ([c614446](https://github.com/tankdonut/torus/commit/c61444690f26d95b42d3438ef5e285739c529f29))
* **extensions/hashline:** list markers survive a range replace ([b2685ca](https://github.com/tankdonut/torus/commit/b2685ca74dfeba8f1bb5c555ae17e7f4f64813a3))
* **extensions/pathmask:** keep the edit row's success and error color ([4e9cd5d](https://github.com/tankdonut/torus/commit/4e9cd5d6de0adcb98ca1c6034b0addc7153f7747))
* **extensions/sandbox:** tear the manager down when shutdown lands mid-activation ([3530879](https://github.com/tankdonut/torus/commit/353087918207fbd92c1d43f5fdb1021badfc8e72))
* **extensions/serve:** the re-triage recipe rides the issues event's labeled action ([865ac0e](https://github.com/tankdonut/torus/commit/865ac0e29da93b9aa574b00fda003c3f19e5c7e3))
* **extensions/serve:** the re-triage trigger serves only its two documented fires ([de579eb](https://github.com/tankdonut/torus/commit/de579eb782d779f541c726b702130e9ee94fe4f5))
* **extensions/work:** the completion summary counts ledger rows again and declined rides only its documented events ([c2616c9](https://github.com/tankdonut/torus/commit/c2616c9fdf40184876d275ca9bca79409f593980))
* **extensions:** keep /setup's gh probe off the engine event loop ([5d30426](https://github.com/tankdonut/torus/commit/5d304261d8a473189a3eae07617b49814bd275ae))
* **extensions:** keep the engine's tool-header styling under pathmask ([b3f16b3](https://github.com/tankdonut/torus/commit/b3f16b33af3492cf6552c3b238a6c983008060f7))
* **extensions:** let a docs directory that cannot be created surface its error ([2b22979](https://github.com/tankdonut/torus/commit/2b22979c79cd5054233276a7b43b8518a2f3fdb7))
* **extensions:** report a scope draft that cannot land instead of throwing past the dialog ([e810152](https://github.com/tankdonut/torus/commit/e810152ae11238a7aa311cfcda887106454af498))
* **extensions:** run the tracker's gh and git probes off the engine event loop ([3abb32f](https://github.com/tankdonut/torus/commit/3abb32f339ff9ade5ad8e73a17f2fc6b46e7c668))
* finish the initiative lint's rename and trim stale rename residue ([d0d3127](https://github.com/tankdonut/torus/commit/d0d312785c54c47e1693bcfb4b7722b2bd727a78))
* finish the vocabulary in the init pointer and the refusal strings ([97cac38](https://github.com/tankdonut/torus/commit/97cac3894f1663e74feadd44f6b9ac49d1732a1b))
* give the dev gate's runner uid a passwd entry in CI ([#210](https://github.com/tankdonut/torus/issues/210)) ([b758646](https://github.com/tankdonut/torus/commit/b75864614c082bdfb9c0367318b774155597eeae))
* keep References line pointers intact in published bodies ([1950e8c](https://github.com/tankdonut/torus/commit/1950e8c2af711dbf6dd790ceb979d320d5870075))
* pin the retro entry's exempted land mentions and bold its tracker mention ([6514e0b](https://github.com/tankdonut/torus/commit/6514e0b0b4a587a314f0b933591915a08d775135))
* refuse unsafe tool names before the hook lookup ([4a90689](https://github.com/tankdonut/torus/commit/4a90689bb454123d4005a3dd4c983004a648824a))
* **site:** capture a torus install, not the operator's machine ([c5fbb26](https://github.com/tankdonut/torus/commit/c5fbb266eda054e1629c2aed6590d1cd0294dc10))
* **site:** keep the update banner out of TUI captures ([364d25a](https://github.com/tankdonut/torus/commit/364d25afa80f77c6b608a490f84f320fded04b74))

## [0.26.0](https://github.com/tankdonut/torus/compare/v0.25.0...v0.26.0) (2026-12-21)


### Features

* defer the external packs off the startup path ([4226a48](https://github.com/tankdonut/torus/commit/4226a4838992ff945f60676f5cb8066010dec7d6))
* **deploy:** publish the Helm chart to the tankdonut chart repository ([#191](https://github.com/tankdonut/torus/issues/191)) ([3f583f1](https://github.com/tankdonut/torus/commit/3f583f18cb3d535ac19be5b38057f8fbd1454dc0))
* **deps:** Update engine to v1.10.0 ([#186](https://github.com/tankdonut/torus/issues/186)) ([e388285](https://github.com/tankdonut/torus/commit/e3882851140f8ed30de7f6eda827d0f253233207))
* **deps:** Update engine to v1.9.1 ([#178](https://github.com/tankdonut/torus/issues/178)) ([dba36a2](https://github.com/tankdonut/torus/commit/dba36a248e33fe4bc896d00dfacc293d0de221c2))
* **deps:** Update the kagent harness module to v1.1.0 ([a8c55e9](https://github.com/tankdonut/torus/commit/a8c55e9e4ea4ee0ba2d8d7a054019504ba01acbf))
* **extensions:** add Radius as a built-in chain provider ([3ef8726](https://github.com/tankdonut/torus/commit/3ef872656821fddcf9f68666c992382cff7362c4))
* **extensions:** add task edges and frontier execution to the plan loop ([#190](https://github.com/tankdonut/torus/issues/190)) ([555aa1e](https://github.com/tankdonut/torus/commit/555aa1e66db73bc86a7d4f996ae37929edc4f7b1))
* **extensions:** mask long torus paths in built-in tool headers ([c7bebcc](https://github.com/tankdonut/torus/commit/c7bebcc220ea096d7bbc52ebd45c84dee79b5658))
* **extensions:** mask paths in bash, powershell, grep, find, ls headers ([3a93312](https://github.com/tankdonut/torus/commit/3a93312d76704cc0b4d66e15da7f308d38cd4e31))
* **tracker:** render tickets as markdown sections that stand on their own ([2228ce6](https://github.com/tankdonut/torus/commit/2228ce6c73296361bce51af6d21f313d06005146))


### Bug Fixes

* **extensions:** move the scratch sweep off the session-start path ([e24b901](https://github.com/tankdonut/torus/commit/e24b90171d3b2503c435e240fbb66da885197d0a))

## [0.25.0](https://github.com/tankdonut/torus/compare/v0.24.0...v0.25.0) (2026-12-11)


### ⚠ BREAKING CHANGES

* **deps:** engine 1.8.0 returns commandTransport "env" from getShellConfig() for Git Bash on Windows, creates /new, /fork and /clone in the session's default directory unless sessionDir is passed, and renames OpenRouter's chat-completions image API to openrouter-chat-images. No torus runtime code uses any of them.
* **deps:** engine 1.6.1 replaces the showCacheMissNotices setting with notices.cacheMisses, notices.cacheWarming, notices.compactionCosts and notices.reasoningDrops (an existing value migrates automatically) and removes SettingsManager.getShowCacheMissNotices() and setShowCacheMissNotices(); no bundled extension calls them.

### Features

* **adapters/kagent:** add the per-turn runner over torus's RPC mode ([262b7c0](https://github.com/tankdonut/torus/commit/262b7c0cb68b6d295adce50b37902560771ddc7e))
* **adapters/kagent:** add the RPC client for torus's RPC mode ([864bc7b](https://github.com/tankdonut/torus/commit/864bc7b99ca676f95f51223d932f03fe42137ab0))
* **adapters/kagent:** map kagent's model onto a torus provider config ([07255d2](https://github.com/tankdonut/torus/commit/07255d2325080d647eccd464bd114a6bcd6b7e3b))
* **adapters/kagent:** park turns on select dialogs for kagent ([bbd4406](https://github.com/tankdonut/torus/commit/bbd4406ced216e50453ed9a5b3ffcefc2af1f23d))
* **adapters/kagent:** port kagent's private-file and process-group helpers ([549d010](https://github.com/tankdonut/torus/commit/549d0103849528bd505855bdd686a1330bc46a85))
* **adapters:** add the kagent harness Go module, entrypoint, and executor ([8918a54](https://github.com/tankdonut/torus/commit/8918a5430a1aceee6b10b24f3ec5cc5052e61798))
* **adapters:** add the kagent harness image and make targets ([db8573b](https://github.com/tankdonut/torus/commit/db8573b96b0451d19c1dd7306625a78ac3d007e5))
* add decision items and the Not yet specified section to the roadmap grammar ([b101ed7](https://github.com/tankdonut/torus/commit/b101ed7e8c68078801540877c5e4c8828ad85c32))
* add the conformance lens and the smell baseline to lens-review ([d166f8f](https://github.com/tankdonut/torus/commit/d166f8f5f9df8131a9c3bb08cda63299b3af64bf))
* carry the seams and the torus-tdd skill into every builder dispatch ([293f7c8](https://github.com/tankdonut/torus/commit/293f7c8c3a59485b1c88bd01e87559e763a923ca))
* **deploy:** add the Helm chart for torus serve and the kagent Harness ([08262e3](https://github.com/tankdonut/torus/commit/08262e328237c75c06bfe9a7c48821653bd22a5a))
* **deploy:** configure the kagent harness from the chart ([cbf998f](https://github.com/tankdonut/torus/commit/cbf998f54421f7d49028465d8a1c602b121609ce))
* **deploy:** give the kagent Agent a named AgentTemplate instead of an inline one ([0eeb83b](https://github.com/tankdonut/torus/commit/0eeb83b91eef417fb9c7f968b1ebd85ea9e1fda9))
* **deps:** bump the engine pin to 1.6.0 ([161952b](https://github.com/tankdonut/torus/commit/161952bc1fa1687016d55fae0f1dfdaf5db70392))
* **deps:** bump the engine pin to 1.6.1 ([bb43e42](https://github.com/tankdonut/torus/commit/bb43e42ac108160e4a988d36a43413b49c20224f))
* **deps:** Update engine to v1.7.0 ([7cf9740](https://github.com/tankdonut/torus/commit/7cf9740e742b6afbe780e57ed9bfb393062ca91e))
* **deps:** Update engine to v1.8.0 ([18cfc51](https://github.com/tankdonut/torus/commit/18cfc511e05e1182d74327f05dd4e1071d1d087b))
* **extensions/automode:** ci baseline deny floor ([a7ff2cb](https://github.com/tankdonut/torus/commit/a7ff2cb6be8488bf6f41bb3637eb7892d8deb9e6))
* **extensions/automode:** ci trust profile parser ([39506b0](https://github.com/tankdonut/torus/commit/39506b0370043cc257562b00682f22609756bd22))
* **extensions/automode:** wire ci trust profile into verdict gating ([ff4e32d](https://github.com/tankdonut/torus/commit/ff4e32dc768e6045f557dfc8edd81d88338184fb))
* **extensions/auto:** the optional PR stage for the unattended loop ([fa032d4](https://github.com/tankdonut/torus/commit/fa032d486dd170c94dbadfaec068d47794c4b0c1))
* **extensions/auto:** unattended stage-chain driver ([aadaf46](https://github.com/tankdonut/torus/commit/aadaf46e9d9e92b67a132155a1adfa24f4ac3fe2))
* **extensions/handoff:** let handoff_session carry a note to the successor session ([5d93c40](https://github.com/tankdonut/torus/commit/5d93c40b268187babbbfa8efb087c5f43fe09f0e))
* **extensions/incognito:** show an incognito chip in the status line ([513a8df](https://github.com/tankdonut/torus/commit/513a8df7cfbc80794a282ec251dd2dbb63554346))
* **extensions/monitor:** add bg:N and mon:N statusline chips ([11adb1d](https://github.com/tankdonut/torus/commit/11adb1d3ce15274f100a3b09dd903a4e2c2cc20e))
* **extensions/plangrammar:** parse the plan grammar once with parsePlan ([e12c250](https://github.com/tankdonut/torus/commit/e12c250363ccb070f70dbc3bbd7f39de32a2270e))
* **extensions/providers:** head the primary chain with zai/glm-5.4 ([b0dd058](https://github.com/tankdonut/torus/commit/b0dd0588698a7631f2acc4a7117abcb74e2139cc))
* **extensions/roster:** fold run verdict fields into beacons and responses ([ec3b792](https://github.com/tankdonut/torus/commit/ec3b792f1544616e12d098790e818c1028633b87))
* **extensions/sandbox:** enforce sandbox under ci trust profile ([8664202](https://github.com/tankdonut/torus/commit/866420276ee760eaf2b4cb135c521a3b8c221d29))
* **extensions/serve:** fence webhook payload rendering ([a6d50fa](https://github.com/tankdonut/torus/commit/a6d50fa9b3e957e8744e6d44187bf80197819ddb))
* **extensions/serve:** github webhook trigger class with HMAC verification ([bb46fd6](https://github.com/tankdonut/torus/commit/bb46fd665ad06affc40af5eb7765da3096dae48f))
* **extensions/serve:** skills param and per-run lookup on the run API ([5a9a532](https://github.com/tankdonut/torus/commit/5a9a5320b53a7c5fadee33e7ce4b7ca3c3206104))
* **extensions/serve:** webhook-driven auto stage chain ([9ab28c4](https://github.com/tankdonut/torus/commit/9ab28c4e60420680edddaf43d0d29ff7e2cf532b))
* **extensions/tracker:** add applyState and comment to both backends ([774ce19](https://github.com/tankdonut/torus/commit/774ce1919a25103e46166d9fd8c39fa7cf45015d))
* **extensions/tracker:** add publish-decisions to project a roadmap as decision tickets ([58d5d23](https://github.com/tankdonut/torus/commit/58d5d239c67e799518ce187fd8b3ee3718151d21))
* **extensions/tracker:** add the GitHub backend through gh ([6659d95](https://github.com/tankdonut/torus/commit/6659d957a96996879cb380bd7fe236c8e022fd4b))
* **extensions/tracker:** add the state and brief commands and ensure the full label vocabulary on init ([ecc6972](https://github.com/tankdonut/torus/commit/ecc69722f76353a5f17848c97dd75d831b1aec55))
* **extensions/tracker:** add the tracker CLI and the torus-tracker skill ([5cca0bf](https://github.com/tankdonut/torus/commit/5cca0bf9547402af603279272c87289c704cf015))
* **extensions/tracker:** add the tracker config and label modules ([9608c89](https://github.com/tankdonut/torus/commit/9608c89ba131832e2adc5b60e7e6204be25c1174))
* **extensions/tracker:** add the tracker core and the local markdown backend ([cd3fd3b](https://github.com/tankdonut/torus/commit/cd3fd3b3404f200dcf499197fa3852840ba6ddab))
* **extensions/tracker:** extend the label vocabulary with the state, category, and decision groups ([a6b5bca](https://github.com/tankdonut/torus/commit/a6b5bcac57617a05b52162c2800181e46340a3db))
* **extensions/tracker:** extract the roadmap grammar into one shared parser ([0efc3b9](https://github.com/tankdonut/torus/commit/0efc3b9c1be96e2cc98623805a0f8fb8eaa4a90d))
* **extensions/tracker:** open a published ticket with its triage state ([d46da41](https://github.com/tankdonut/torus/commit/d46da41c0512cfc40b6a23531700691d86d93dd2))
* **extensions/tracker:** open every published plan ticket ready-for-agent ([9ac712f](https://github.com/tankdonut/torus/commit/9ac712f91e6acf84621c7e967b1c0942b07a29f6))
* **extensions/tracker:** pin the GitHub write spacing with TORUS_TRACKER_SPACING_MS ([e5d70b4](https://github.com/tankdonut/torus/commit/e5d70b4a5656b39b005160d3df80acfd056f0348))
* **extensions/tracker:** print the resolved label vocabulary and hold triage against a scope bar ([2124356](https://github.com/tankdonut/torus/commit/2124356680bac0e3fcc3776b1b7173cec1586442))
* **extensions/tracker:** write the repo-local pointer docs/agents/tracker.md on init ([f6091ed](https://github.com/tankdonut/torus/commit/f6091ed41b0f23e8c6b12227c21a8a90304d136f))
* **extensions/ui:** make the trust dialog timeout a config knob ([897579f](https://github.com/tankdonut/torus/commit/897579f23d86a17e9fc4f7e42163061845eae05f))
* **extensions/ui:** state glyphs on the goal banner ([38ed769](https://github.com/tankdonut/torus/commit/38ed7699e0f3d74faf55bc13a7a0831556b7a805))
* **extensions/ui:** status-band placement and chip separator for the goal banner ([0e65c07](https://github.com/tankdonut/torus/commit/0e65c07997b3f1a227c5c0100e78b16bcf2046f5))
* **extensions/work:** refuse to bind plans that fail the plan lint ([4313393](https://github.com/tankdonut/torus/commit/431339356046bc8d7a908b116b635908703937d7))
* **extensions/work:** typed lens verdict rows ([bb54bac](https://github.com/tankdonut/torus/commit/bb54bacc37c8f07e56e0227456b15a06d1821926))
* **extensions:** add session handoff for slice-boundary continuation ([e11e848](https://github.com/tankdonut/torus/commit/e11e848f66c3fe00ece2e32e21da5e1aea48ea53))
* **extensions:** align the status band on glyph heads padded to one column ([a5f3adb](https://github.com/tankdonut/torus/commit/a5f3adbba0d48c639fad5116618f4707eaf7635c))
* **extensions:** plan grammar lint ([7c1c5f9](https://github.com/tankdonut/torus/commit/7c1c5f958b8e97612b6ba5aa42cba40e83a353fd))
* **extensions:** untrusted-input fence module ([4afc2dd](https://github.com/tankdonut/torus/commit/4afc2dd1b303a60830e1dcda75bff02ab91673f9))
* paint the active goal as a full-width banner above the editor ([ab690fc](https://github.com/tankdonut/torus/commit/ab690fcb678d91818453821f0188dc11ba9edceb))
* pass the lens stage only on four lens verdicts ([cf043ac](https://github.com/tankdonut/torus/commit/cf043aca10cc348e84b29a15113cfb2918709b3d))
* publish the kagent harness image on every torus release ([88adb78](https://github.com/tankdonut/torus/commit/88adb78af03bddc32ff84e4a5d2187e38126f910))
* route the primary chain through opencode-go/glm-5.4 ([48591fd](https://github.com/tankdonut/torus/commit/48591fd0e6249d84cc96f2b5314002c1da0c4bce))
* **runtime:** fence CLI for untrusted event fields ([d371007](https://github.com/tankdonut/torus/commit/d37100737f37d40ea6fe5113c5ef359df2017695))
* scale the review to the change-set and gate plans on a mechanical pass ([75b572d](https://github.com/tankdonut/torus/commit/75b572d81a600e940a47fe04ac78816c09b22d12))
* skills-spec test admits disable-model-invocation as a boolean ([dbf4ce9](https://github.com/tankdonut/torus/commit/dbf4ce9d960acb1ce214097f63df7cd9834d2422))
* **skills/torus-domain-modeling:** add the torus-domain-modeling skill and its glossary and ADR formats ([c023fce](https://github.com/tankdonut/torus/commit/c023fce4da2cdccaea4d0aba878e934b7c68aa1a))
* **skills/torus-retro:** add the retro skill with its work ledger digest ([63cdeb3](https://github.com/tankdonut/torus/commit/63cdeb3f2e0dcf6fdacf91af5aeb404ed9583925))
* **skills/torus-triage:** add the torus-triage skill and its agent brief template ([e621845](https://github.com/tankdonut/torus/commit/e621845593ad467fa5378fd822f4bb37d8e8f16e))
* **skills:** add the torus-tdd skill with its contract test ([ed5a6c3](https://github.com/tankdonut/torus/commit/ed5a6c3a9fa4fb81537dd71823d6c985d1a01f98))


### Bug Fixes

* **adapters/kagent:** end a turn on a provider error with the engine's message ([50ca7a5](https://github.com/tankdonut/torus/commit/50ca7a518a19f2fb0f9f3edabe8ad41514bf8ed1))
* **adapters/kagent:** give the sandboxed engine boot a 60-second command timeout ([2f8115b](https://github.com/tankdonut/torus/commit/2f8115b85e972d8ccad840e691e1a6c174588d71))
* **adapters/kagent:** let a handler-started run outlive the handled disposition ([c762c46](https://github.com/tankdonut/torus/commit/c762c46f500fef5f8b12cf672bbf0b133168ad43))
* **adapters/kagent:** resume a park out of the handled window through the record loop ([c4f005f](https://github.com/tankdonut/torus/commit/c4f005f386ce3aa2b2211901f149aeddddf72752))
* **ci:** re-verify the live head sha before approval and merge ([65cb5eb](https://github.com/tankdonut/torus/commit/65cb5eb7bce0800e64e22378fa6e3f5c61668f72))
* **ci:** verify the torus reviewer's identity before auto-approval ([243197a](https://github.com/tankdonut/torus/commit/243197af314e8a48381473b3c7bee3af6918edda))
* **deploy:** keep release-please to the Helm chart's tagged appVersion line ([#166](https://github.com/tankdonut/torus/issues/166)) ([3f2611e](https://github.com/tankdonut/torus/commit/3f2611ec6f0ebadc797c1c11cf8607e89b30f03b))
* **deps:** override the engine's exact-pinned cross-spawn and minimatch ([7cf9740](https://github.com/tankdonut/torus/commit/7cf9740e742b6afbe780e57ed9bfb393062ca91e))
* **deps:** update dependency @anthropic-ai/sandbox-runtime to v0.0.83 ([#134](https://github.com/tankdonut/torus/issues/134)) ([687ae48](https://github.com/tankdonut/torus/commit/687ae48668bfe3da57d795070dd5d0149ca36d43))
* **deps:** update dependency pi-web-access to ^0.48.0 ([#139](https://github.com/tankdonut/torus/issues/139)) ([dae62ce](https://github.com/tankdonut/torus/commit/dae62ce444d542aff2e06438f99e80aa6a3cc13b))
* **deps:** update module github.com/a2aproject/a2a-go/v2 to v2.9.0 ([#151](https://github.com/tankdonut/torus/issues/151)) ([f66c6b9](https://github.com/tankdonut/torus/commit/f66c6b9c328667688de5a9e113f2fc13bccbbcea))
* detect the real digest source when resolving the harness image reference ([c83c13c](https://github.com/tankdonut/torus/commit/c83c13c7d0614c3b10597f264d2317d18fe4585a))
* **extensions/ask:** sanitize control characters in torus_ask strings ([dd5d843](https://github.com/tankdonut/torus/commit/dd5d84312e9bacd41f7205f4e27a6d91f185acdd))
* **extensions/auto:** anchor gate and lens one-shots to the driver's project ([4a39dc7](https://github.com/tankdonut/torus/commit/4a39dc7fd94db821f5cc511ceb875ff9c10afeff))
* **extensions/auto:** bind-first execute-stage task contract ([133c473](https://github.com/tankdonut/torus/commit/133c473c414d14bfe043bea479798f5bec88240f))
* **extensions/auto:** directive plan-stage task and early artifact failure ([13117aa](https://github.com/tankdonut/torus/commit/13117aa067ed4075deac3be5be9c237a99fb3f32))
* **extensions/auto:** freshen the gate signal and honor usage refusals ([ab61e5c](https://github.com/tankdonut/torus/commit/ab61e5c31e93822710071e196ae52b8826ce7fd7))
* **extensions/automode:** keep trust guards registered under bypass with the ci profile ([bdcb3ae](https://github.com/tankdonut/torus/commit/bdcb3aece4ff69fb5d19d166068d565e2268c600))
* **extensions/auto:** one state root for the driver's coordination artifacts ([6056679](https://github.com/tankdonut/torus/commit/6056679409adbbf02ffe1d54ae0c0f7fc779fc18))
* **extensions/auto:** stop one-shot children when their stage resolves ([c545740](https://github.com/tankdonut/torus/commit/c5457406fde7598dd680448b8b0c522188dd4be1))
* **extensions/auto:** unattended gate-stage prompt contract ([7160b2b](https://github.com/tankdonut/torus/commit/7160b2b0b2c788c0288ab43fce29da281aa55d25))
* **extensions/browser:** match esc and ctrl+c through the kitty keyboard protocol ([5135325](https://github.com/tankdonut/torus/commit/5135325f7f570cb8a7c061c016dd256daef3643b))
* **extensions/fsutil:** resolve main checkouts without spawning git ([4531f80](https://github.com/tankdonut/torus/commit/4531f8038e7eda990c2b4d29e2b1e902a012936d))
* **extensions/hashline:** gate the bash mutation note on live anchors and dedupe it ([a75c329](https://github.com/tankdonut/torus/commit/a75c32978bdfc6f5373b99933dbd3306f44e145e))
* **extensions/hashline:** make every emitted anchor addressable and truthful ([c0632a7](https://github.com/tankdonut/torus/commit/c0632a7c0c5102ee5e5be163fd2e2667fa2407e8))
* **extensions/interactive:** forward kitty-protocol keys to the child as legacy bytes ([1a7b5a5](https://github.com/tankdonut/torus/commit/1a7b5a5caec1e14682932763e6ef43ba192a36ac))
* **extensions/osnotify:** drop assignment-in-expression leftovers from the bus slot ([d24cfcb](https://github.com/tankdonut/torus/commit/d24cfcb1bc9acd8c975972b7e18617516f9fdad1))
* **extensions/osnotify:** persistent session-bus sender so GNOME groups the toasts ([11cab5e](https://github.com/tankdonut/torus/commit/11cab5eba889b9ea53461f0180633378cb63ddbb))
* **extensions/osnotify:** share the notification bus handle across module instances ([07f31c3](https://github.com/tankdonut/torus/commit/07f31c3f764e56148d66c2a0bafbcb5aece2b965))
* **extensions/providers:** walk the model chain when the main session's model fails ([8388b15](https://github.com/tankdonut/torus/commit/8388b15cfcaa8de054cb4587e101218c97177cea))
* **extensions/rpc:** reject a send to an exited child at once ([1b5ed70](https://github.com/tankdonut/torus/commit/1b5ed703ffd3fc592fb7805fbdc7435309fd2760))
* **extensions/serve:** crash-resume persistence, process-wide auto serialization, and the webhook PR plumbing ([06e7086](https://github.com/tankdonut/torus/commit/06e7086bb952fbf81085daa20553d40320873d2f))
* **extensions/session-title:** stop late stream events from re-arming the idle cap ([27b17c6](https://github.com/tankdonut/torus/commit/27b17c6ef7613212ffea84e06d82ca99651c6986))
* **extensions/team:** sweep the state tree once when rehydrating teams ([55837ad](https://github.com/tankdonut/torus/commit/55837ad8aa959dccabfce343a27977888c2de849))
* **extensions/todo:** count only the current list in the todo surfaces ([b0d2993](https://github.com/tankdonut/torus/commit/b0d299375c497e983cd5642fd10ce1b84906ac6b))
* **extensions/todo:** spell out statuses for the model and report unchanged writes ([dfabc6f](https://github.com/tankdonut/torus/commit/dfabc6f97dfd67498ac7bd0449e4877ab80bbc3c))
* **extensions/tracker:** close the review findings across the tracker surface ([128f3e4](https://github.com/tankdonut/torus/commit/128f3e40fc35ba729056dded002b11895f12185e))
* **extensions/tracker:** compare the trimmed title when refusing a foreign roadmap's tickets ([b1ac58d](https://github.com/tankdonut/torus/commit/b1ac58d9c872116350afa9331ede7ef4f477095c))
* **extensions/tracker:** keep the untouched triage group's labels on a single-field state change ([dcebb18](https://github.com/tankdonut/torus/commit/dcebb189777f16dbd517391cd8bb6ad57768b813))
* **extensions/tracker:** read an empty label list as no labels ([215ca90](https://github.com/tankdonut/torus/commit/215ca901ab0b5ad3aae33258926b9aeb2dc7c9de))
* **extensions/tracker:** read blockedBy in the shape gh emits ([07dcd32](https://github.com/tankdonut/torus/commit/07dcd324fe2aecab1115c416c07d07803738c0cb))
* **extensions/tracker:** refuse to project a roadmap onto another roadmap's tickets ([f30e421](https://github.com/tankdonut/torus/commit/f30e42135ccd494e56711c983dc752d4bd1aae54))
* **extensions/tracker:** treat a label the repository already carries as ensured ([0b824f4](https://github.com/tankdonut/torus/commit/0b824f4f507ee99e0b5fbf8f45d9e76b74a22e61))
* **extensions:** carry the goal banner payload across module roots ([c294eec](https://github.com/tankdonut/torus/commit/c294eec0c9e8e043d187683c8e6567a766032358))
* **extensions:** keep command-executing tools out of ci-profile sessions ([4a852be](https://github.com/tankdonut/torus/commit/4a852be86c150f495c30f7d25482c67e937c23e3))
* **extensions:** name .ts files directly in relative imports ([3ea4e28](https://github.com/tankdonut/torus/commit/3ea4e287ca085dee8d5bf8e585babf936b8b2319))
* **extensions:** pad the torus head only while fleet or goal rows share the band ([2ab0870](https://github.com/tankdonut/torus/commit/2ab0870e773a21efe2302b4696563b750b3f6cf0))
* **extensions:** preserve crash-resume plan state across trigger bookkeeping ([e24e2c9](https://github.com/tankdonut/torus/commit/e24e2c9db92ca1280cdcc2d46166a9fbc0a0b60c))
* **extensions:** round cost chips to 3 decimals like the engine footer ([abfeef7](https://github.com/tankdonut/torus/commit/abfeef7b05f798176945d05105b79ec4db464b5c))
* **scripts/audit-gate:** drop the shipped picomatch allowlist entry ([6cf0609](https://github.com/tankdonut/torus/commit/6cf0609970015a529d42d61f192a2c78af7f906b))
* scrub git's hook environment before the pre-commit suite ([4db2d46](https://github.com/tankdonut/torus/commit/4db2d46ec5642efa9cc7ee2abcd3cd7a4c0e798b))
* **skills/torus-retro:** fold every printed digest field ([4f89b18](https://github.com/tankdonut/torus/commit/4f89b18bdf8e4cce5928259ae306cade76c0c496))
* **skills/torus-retro:** skip a row the digest cannot read and print one line per row ([5a620cc](https://github.com/tankdonut/torus/commit/5a620cc907901b51263528af296eb34149bf7e83))
* survive a missing digest in the resolver output ([5aa1ab7](https://github.com/tankdonut/torus/commit/5aa1ab7a3af50e6f4189b6c8dd45ea2cd3d357cb))
* take the harness image digest from a noisy resolver output ([a3271ee](https://github.com/tankdonut/torus/commit/a3271eec0fa89b141949448cf30496becdd0bc21))
* **tests:** create the dist directory the sbom test stages under ([#167](https://github.com/tankdonut/torus/issues/167)) ([f5eff74](https://github.com/tankdonut/torus/commit/f5eff74384619a00c28329f433f5b8a4b5813af0))
* **tests:** read disable-model-invocation without unquoting and commit its temp-copy legs ([dcb7ab4](https://github.com/tankdonut/torus/commit/dcb7ab4a47f3868c1fd6d284fe10ab828fee4d65))
* **tracker:** fail closed on a bad Kind line and test every decision-item detail rule ([5bf0ad8](https://github.com/tankdonut/torus/commit/5bf0ad83f8e95c8ba9a11cd156d17ee338195b52))

## [0.24.0](https://github.com/tankdonut/torus/compare/v0.23.0...v0.24.0) (2026-11-18)


### Features

* add incognito mode (memoryless sessions with exit-time log sweep) ([e943bed](https://github.com/tankdonut/torus/commit/e943bed3dc1181123b0beb4d8250a563840981da))
* **deps:** Update engine to v1.5.0 ([#106](https://github.com/tankdonut/torus/issues/106)) ([972113d](https://github.com/tankdonut/torus/commit/972113d5e93fb315dcf5884391771b8a258e2d74))
* **deps:** Update engine to v1.5.2 ([ef408e9](https://github.com/tankdonut/torus/commit/ef408e9b6a944ad2b56a9e518aa96e6c8575b526))
* **extensions/ask:** multi-select questions with checkbox rows ([dc53b1a](https://github.com/tankdonut/torus/commit/dc53b1a75cefcb80fe21efbd623217f6f41d508e))
* **extensions/fleet:** delegation pane lifecycle moves to fleet/panes ([6ff856d](https://github.com/tankdonut/torus/commit/6ff856dab6135f1f41836435faa6154b5cf43c18))
* **extensions/fleet:** one status-glyph table behind all run and doctor markers ([c398958](https://github.com/tankdonut/torus/commit/c398958ca35719bd511a716255b607493303b094))
* **extensions/markers:** one typed home for every torus.* marker customType ([83cbcb5](https://github.com/tankdonut/torus/commit/83cbcb53d1e52ecb1960f70711752e6db012276c))
* **extensions/notify:** render torus.bg-exit like monitor-fired markers ([d44a704](https://github.com/tankdonut/torus/commit/d44a704605f3e64748326e2909d9012d2283a5a5))
* **extensions/osnotify:** route team shutdown toast through a builder ([7096a0f](https://github.com/tankdonut/torus/commit/7096a0f4063108787e79f61f2319c2adad7e150f))
* **extensions/platform:** single isEngineChild helper for the engine-child check ([2bc946e](https://github.com/tankdonut/torus/commit/2bc946e33b1ce34ebbfdd9c1eb7ef7b0284d8cd7))
* **extensions/registry:** carry the full run record in the beacon store ([c4a01d3](https://github.com/tankdonut/torus/commit/c4a01d31059da9c3b34144e232446dbf343e705b))
* **extensions/registry:** one registration per run; records cache over the beacon store ([a0ca0c1](https://github.com/tankdonut/torus/commit/a0ca0c103cb556aea3a3de3a9dda9adfdb2892e2))
* **extensions/registry:** store-first run recovery; log scan demoted to legacy fallback ([b5baebc](https://github.com/tankdonut/torus/commit/b5baebc95397b927e9f5d8cbb74746ae0e7f9050))
* **extensions/session-title:** idle-cap title attempts on stream silence ([ab52d86](https://github.com/tankdonut/torus/commit/ab52d86602e7c955a7507a5263bcb78730ab5247))
* **extensions/session-title:** walk title candidates in one call on a 10s cap ([daa751e](https://github.com/tankdonut/torus/commit/daa751e279053ec34a7f3a3b97c3bf07813f277d))
* **extensions/shared-state:** one leaf owns every Symbol.for key and slot ([9439c69](https://github.com/tankdonut/torus/commit/9439c69428eacc030249bc411d3dfacd077c4968))
* **extensions/team-runtime:** judge member legs by work, not turns ([ab38789](https://github.com/tankdonut/torus/commit/ab387897ceb657a7e33bd2722173ddd64edbdf2e))
* **extensions/team:** fanout completions wake through the gate, coalescer deleted ([052be41](https://github.com/tankdonut/torus/commit/052be41b1f04332b213f13828adec63ccb03e8c3))
* **extensions/ui:** one usage-error dialect via cmdUsage across command sites ([027bad4](https://github.com/tankdonut/torus/commit/027bad4c8d074871e054e746ca1fbf9e295a61e7))
* **extensions/ui:** shared trust-dialog labels, timeout, and durability lines ([aac2ab4](https://github.com/tankdonut/torus/commit/aac2ab4f4a12301f97ced2573de1d10e14aebf38))
* **extensions/wake-gate:** gate-level idle debounce replaces team's wake coalescer ([9aa6487](https://github.com/tankdonut/torus/commit/9aa6487b1097a814628bbd6656ec41e6a22a0f2d))
* **extensions/wake-gate:** one torusWake grammar for all wake producers ([ff27fef](https://github.com/tankdonut/torus/commit/ff27fefa2da0eb0aaf5e2502b3f41fadf0c85bc4))
* **extensions/wake-gate:** rename the wake spool knob to TORUS_WAKE ([34834e7](https://github.com/tankdonut/torus/commit/34834e74cffe21e4133be2b214510e510342db03))
* **extensions/wake-gate:** typed wake events through one deliverWake entry point ([b8973fe](https://github.com/tankdonut/torus/commit/b8973fee367e9401b1e7cdac16214a855643d4a4))
* **extensions/worktrees:** count the session's live worktrees as wt:N ([3d135cf](https://github.com/tankdonut/torus/commit/3d135cf6f534980075e52bf1f7e9123ba180e28d))
* **extensions:** block writes into phantom twin state dirs ([db50df4](https://github.com/tankdonut/torus/commit/db50df4716567ed62089f198ea23e8284a9e36af))
* **extensions:** centralize chain resolution on the shared no-work memo ([61f907d](https://github.com/tankdonut/torus/commit/61f907dc9c98f75fde3409fcf74b19283b0db532))
* **extensions:** gate chain providers on credential presence and surface chain fallbacks ([a8c22c5](https://github.com/tankdonut/torus/commit/a8c22c577f5042e81298f046b74ef5bc26e5fa6b))
* **extensions:** one child-process runner with a unified 2s SIGKILL ladder ([87ec8c5](https://github.com/tankdonut/torus/commit/87ec8c5aabe6b974b985e04bd1894d72fd5f1435))
* **extensions:** render the goal chip as a state marker ([1b05d9e](https://github.com/tankdonut/torus/commit/1b05d9e851a506bec42a09de06b6199ac31b5224))
* **extensions:** single-home text formatters in text.ts and fleet/theme-kit ([806d2ae](https://github.com/tankdonut/torus/commit/806d2ae2516ef19fae707c12d845be566bfc55c2))
* **skills/lens-review:** adopt the plan-gate review grammar ([62752ed](https://github.com/tankdonut/torus/commit/62752ed165a0079994213970d92fcde26817ee0a))
* **skills/torus-execute:** pin the F1 lens-review wiring reference ([36d8c89](https://github.com/tankdonut/torus/commit/36d8c891ff0a6f22544a382afe82ca42e1d1454a))
* **skills/torus-execute:** route F1 code review through lens-review ([8534705](https://github.com/tankdonut/torus/commit/85347054a4d90911264e7868a5f86d34a81f9599))
* **skills/torus-plan:** validate adopted defaults through the ask tool ([129f1cf](https://github.com/tankdonut/torus/commit/129f1cf265923d79dc49ab56a2cfd5dfb1bd2aa7))
* warn when a dispatch names a tool the target persona withholds ([2613637](https://github.com/tankdonut/torus/commit/26136371a2738dbb483c1ea225954443bd684d74))


### Bug Fixes

* **deps:** update dependency @anthropic-ai/sandbox-runtime to v0.0.82 ([#123](https://github.com/tankdonut/torus/issues/123)) ([7442d7a](https://github.com/tankdonut/torus/commit/7442d7a67a9bb3481c5cd87e8fc9839712fcfbc8))
* **deps:** update dependency pi-web-access to ^0.47.0 ([#111](https://github.com/tankdonut/torus/issues/111)) ([e87a84d](https://github.com/tankdonut/torus/commit/e87a84d9236d00815f52b87df9653c24d9f7dc3f))
* **extensions/ask:** record custom answers on enter instead of stashing a draft ([c233f77](https://github.com/tankdonut/torus/commit/c233f770ff44a030004272849754ef02a785517f))
* **extensions/browser:** draw the fleet list rule at frame width and pin capture chains per boot ([c9dcf37](https://github.com/tankdonut/torus/commit/c9dcf3734267a48010fac32ac74cf833255ce143))
* **extensions/browser:** match the fleet list rule to the frame width and harden the capture harness ([48429be](https://github.com/tankdonut/torus/commit/48429be9d705ebce867d89d9e24393ecb03f1530))
* **extensions/child-run:** killOnCap restores astgrep's mid-stream cap kill ([cf80985](https://github.com/tankdonut/torus/commit/cf809851ab4941c3bb8028a1a261883c02146e20))
* **extensions/goal:** queue the goal kick behind an in-flight run ([ad57111](https://github.com/tankdonut/torus/commit/ad57111d4c9f1824b964c0fa5220039b275408af))
* **extensions/monitor:** mark truncated monitor-fired wake tails ([338cc5a](https://github.com/tankdonut/torus/commit/338cc5ae05a31e650c9dd17927b084b5d53f92a5))
* **extensions/monitor:** truncate bg-exit wake tails from the start ([5b9a0ae](https://github.com/tankdonut/torus/commit/5b9a0ae12b419190b08153e4678462a83ced7f7b))
* **extensions/notify:** allow marker rendering on darwin ([5e427f0](https://github.com/tankdonut/torus/commit/5e427f0132356b03a151ae43d567efb3a346cadb))
* **extensions/registry:** liveness parity for dead-writer store beacons on recovery ([d08dc07](https://github.com/tankdonut/torus/commit/d08dc0753f13d9e444fbd07bbe7039ae7772a67d))
* **extensions/registry:** persist member beacons and reap zombie running beacons ([0aa6978](https://github.com/tankdonut/torus/commit/0aa6978a62a8510593afae4b4957b9684785b30b))
* **extensions/session-title:** rename mid-turn instead of refusing ([acd2994](https://github.com/tankdonut/torus/commit/acd2994a2a48981772c8aa74963aded46584185e))
* **extensions/session-title:** send a session id so opencode-go candidates route ([bcce199](https://github.com/tankdonut/torus/commit/bcce19900228f9fab4eab0415a54774884e075da))
* **extensions/session-title:** split failure classes, kill provider retry waits ([7068597](https://github.com/tankdonut/torus/commit/7068597258c8ad4c6a391127bf260837b1f0a1c6))
* **extensions/session-title:** surface error responses and cap the title call ([55cb3b2](https://github.com/tankdonut/torus/commit/55cb3b2eb69354465ebeeaaabcbc3099e2d59027))
* **extensions/session-title:** walk the whole fast chain instead of stopping at its head ([5dfd895](https://github.com/tankdonut/torus/commit/5dfd895b22f9125e4efbb2141f8d2f94be8af4a2))
* **extensions/team:** blocking fan-out completions emit direct result markers off the wake gate ([15af8b1](https://github.com/tankdonut/torus/commit/15af8b1b745f27257bebf9c82fc904d5e5b0e5a4))
* **extensions/ui:** persist statusline model state across rebinds ([f744234](https://github.com/tankdonut/torus/commit/f744234723084bcb1f54b03dbc0b85337ccfa665))
* **extensions/ui:** track the model's provider field so the statusline highlight follows the live leg ([74ea025](https://github.com/tankdonut/torus/commit/74ea025a857377dc1571cb4377d545acec421f9c))
* **extensions/work:** skip ledger rows without a string text/event in readLedger ([7d49f65](https://github.com/tankdonut/torus/commit/7d49f6555537a89cd23d01a8af5a32f694bd62f9))
* **extensions:** carry walk spend across chain legs in the delegate strip ([eb7e80d](https://github.com/tankdonut/torus/commit/eb7e80d7e41892a81fa165b23c7a33ce9d82acd1))
* **extensions:** drop the delegation registry on session replacement ([9ff74e5](https://github.com/tankdonut/torus/commit/9ff74e5609f60c28afea09a80e10037adc870020))
* **extensions:** keep the live delegation transcript on the leg doing work ([00dc515](https://github.com/tankdonut/torus/commit/00dc51593cbbc1d345f418bf9f7aefef4dde2987))
* **extensions:** keep the SIGKILL escalation armed across a resolveOnTimeout finish ([ce97937](https://github.com/tankdonut/torus/commit/ce97937f3776e34f209f037a708b214aaf4acc40))
* **extensions:** walk the delegation chain off a settled-but-dead tail and highlight the live statusline provider ([80658fa](https://github.com/tankdonut/torus/commit/80658fadde23afbb359ec5b9d69cd0f758ca2bb8))

## [0.23.0](https://github.com/tankdonut/torus/compare/v0.22.0...v0.23.0) (2026-11-08)


### Features

* **extensions/interactive:** hold the final frame briefly after child exit ([de3a748](https://github.com/tankdonut/torus/commit/de3a748fd44f5256907b9f1381e68744666d7744))
* **extensions/interactive:** interpret PTY output with a headless xterm emulator ([56ec8f6](https://github.com/tankdonut/torus/commit/56ec8f603959d66b63332ad4c265d690c8b8e58d))
* **extensions/ui:** seed the session-cost chip from session entries ([387b4a3](https://github.com/tankdonut/torus/commit/387b4a35e2d55aebc37017981000ffc9f59a776a))
* **extensions:** background delegation echoes say the session wakes on completion ([3f4f6af](https://github.com/tankdonut/torus/commit/3f4f6af11be68987c04d16c0905c81b6c1891ecb))
* **extensions:** fold delegation spend into the session cost chip ([f09658a](https://github.com/tankdonut/torus/commit/f09658a2d0742083ac140817a5b3de2dbb299b0c))
* **extensions:** terminalize orphaned delegations and spool undelivered wakes ([eb13432](https://github.com/tankdonut/torus/commit/eb13432a77c6a13034a1a07b1f0640506b2d86ef))
* **site:** apply the refreshed site-design method to the docsite ([119a839](https://github.com/tankdonut/torus/commit/119a8395ea2d71a32c4e7b0f6200fcc3ecc78523))
* **site:** open dark by default with theme-aware terminal objects ([52db1cc](https://github.com/tankdonut/torus/commit/52db1cc7c2b959e8e5f851cfa4f492e241caadc0))


### Bug Fixes

* **extensions/fleet:** pause the strip clock while a team member idles ([bde6a65](https://github.com/tankdonut/torus/commit/bde6a65d9d067e7d81ca27da79d4381235a534b3))
* **extensions/interactive:** answer terminal queries and pin child terminal identity ([5323a0c](https://github.com/tankdonut/torus/commit/5323a0c61384b549435bd3870b4ced63089fcb78))
* **extensions/persona-theme:** resolve the base theme instance from the live theme's name ([1c60fec](https://github.com/tankdonut/torus/commit/1c60fecc441ad04ace0bac3a259f90b1aa2dfce7))
* **extensions/roster:** reconcile delegation spend after a reload ([822b735](https://github.com/tankdonut/torus/commit/822b735c36a93f7b743160b90191808dfc6f35c4))
* **extensions/ui:** unify chip separators and rename fleet: to cost: ([d6703c5](https://github.com/tankdonut/torus/commit/d6703c5b6188e9b708667767dd8dc5f3960b0721))
* **extensions:** survive session rebinds in statusline and cursor timers ([b70042e](https://github.com/tankdonut/torus/commit/b70042eedc421cdffb55a9a3e7af90029b1cb0f1))
* **site:** recapture both theme variants at the pinned engine pane width ([d221558](https://github.com/tankdonut/torus/commit/d221558aaca67fe44acb414e010e46e004beccca))

## [0.22.0](https://github.com/tankdonut/torus/compare/v0.21.0...v0.22.0) (2026-11-05)


### Features

* **agents:** add critic persona to the roster ([df2068f](https://github.com/tankdonut/torus/commit/df2068fb8651d2d0d61622674b3bad159e89e361))
* **extensions/handles:** make [@handles](https://github.com/handles) steerable from the input box ([49bdae2](https://github.com/tankdonut/torus/commit/49bdae2595ce5695208882bd6cd68ad8da5d950d))
* **extensions/monitor:** add torus_bg one-shot background commands ([190077c](https://github.com/tankdonut/torus/commit/190077cce86b0195aa3664b628cb0866cbeb6687))
* **extensions/session-title:** regenerate /rename from a layered session brief ([d13a190](https://github.com/tankdonut/torus/commit/d13a190bd20da38f7f554ecdf5c10ac3a8cdd828))
* **extensions:** add status filter to torus_results list ([74742cd](https://github.com/tankdonut/torus/commit/74742cdbb2b3a668ae963fc2c5177cec7eb6bbc3))
* **skills/site-design:** fold taste-skill v2.5 methods into the skill ([d83d057](https://github.com/tankdonut/torus/commit/d83d057b45f1f0d5bf32ba9ebafdec3bc355e177))
* **skills/torus-plan:** gate plans through torus-plan-review ([0046e21](https://github.com/tankdonut/torus/commit/0046e21286b07d584ecd7d7c0b680971fa439edf))
* **skills:** add torus-plan-review gate skill ([8922f58](https://github.com/tankdonut/torus/commit/8922f5872ce1a830756794afbe6c726e386c8573))


### Bug Fixes

* **deps:** update dependency pi-web-access to ^0.46.0 ([#101](https://github.com/tankdonut/torus/issues/101)) ([be2b2f8](https://github.com/tankdonut/torus/commit/be2b2f8b03f8d05bade87b401e7492f2489e39ba))
* **extensions/browser:** restore spacing above user blocks in delegation transcripts ([1d3bfcc](https://github.com/tankdonut/torus/commit/1d3bfccab384af12ccb54642e08268f6cf963f99))
* **extensions:** make delegation log names collision-proof ([8cf7e2a](https://github.com/tankdonut/torus/commit/8cf7e2aaab4a4a9d66650d44c86646ee304ae900))

## [0.21.0](https://github.com/tankdonut/torus/compare/v0.20.0...v0.21.0) (2026-11-02)


### Features

* **extensions/memory:** reject personal-life PII from memory by default ([307ce4a](https://github.com/tankdonut/torus/commit/307ce4a9045e40f5f055310d12143a475b6ecc48))
* **extensions/monitor:** steer waiting models to end the turn instead of polling in-turn ([17fbdd9](https://github.com/tankdonut/torus/commit/17fbdd9a3bbd9c1bf1043b636c25868bc22cc51c))
* **extensions/sessions:** add scope flag to torus_sessions search ([501d92f](https://github.com/tankdonut/torus/commit/501d92f7d5fbd04e694ecffbc0b155c511db4ca3))
* **extensions:** store child session transcripts under the state dir ([b2f2355](https://github.com/tankdonut/torus/commit/b2f2355e1f8a6cc91538d2dcc263fe167e42fdc2))


### Bug Fixes

* **deps:** update dependency pi-web-access to ^0.45.0 ([#93](https://github.com/tankdonut/torus/issues/93)) ([c1288a2](https://github.com/tankdonut/torus/commit/c1288a2158c73dba7ce34cb9e532664e1f4893bc))
* **scripts:** find unnamed and cross-root child sessions in the migration ([8d0509b](https://github.com/tankdonut/torus/commit/8d0509bce7b3e0901466ec7d513f2241a8befe8b))

## [0.20.0](https://github.com/tankdonut/torus/compare/v0.19.0...v0.20.0) (2026-11-01)


### Features

* **agents/librarian:** clone into the canonical scratch root ([ebda5bc](https://github.com/tankdonut/torus/commit/ebda5bc114cf90716ef06267cebd7212e41ec0ed))
* **extensions/automode:** fastpath scratch-confined file operations ([dc9f2ac](https://github.com/tankdonut/torus/commit/dc9f2ac449828a01cf74ec49a6bf24b0ceeee2b5))
* **extensions/roster:** sweep stale scratch entries at session start ([2b060a2](https://github.com/tankdonut/torus/commit/2b060a206582c315ed2914c04615bff2cc1cd251))
* **extensions/sandbox:** make the scratch root writable in the full sandbox ([cd2013d](https://github.com/tankdonut/torus/commit/cd2013dfe44a809e9b81fbd33d68349c249e7921))
* **extensions:** absorb pi-lsp-client's footer status into the lsp chip ([97af8b0](https://github.com/tankdonut/torus/commit/97af8b0318e4783ec72b2c902c2694f16d09b702))
* **extensions:** accent, click-routable alt+t-all chip and fleet-colored wake markers ([bc6016b](https://github.com/tankdonut/torus/commit/bc6016b1d08be3d87237b761ca53a96d3b3c6934))
* **extensions:** alt+m cycles the session permission mode ([b8c5023](https://github.com/tankdonut/torus/commit/b8c5023792b495ed2e937c82d6259becf55e6efc))
* **extensions:** drop the duplicative in-flight delegate chip ([91af556](https://github.com/tankdonut/torus/commit/91af55676263b13bd6559297dda54e6abafe31f7))
* **extensions:** export a canonical scratch dir beside the state dir ([c1395b8](https://github.com/tankdonut/torus/commit/c1395b8ebb2d59065104b730af27eef27ded4c40))
* **extensions:** match the MCP chip to the sbx chip style ([e399054](https://github.com/tankdonut/torus/commit/e3990544f4f54c08bcaca40088d976b1e497fdba))
* **extensions:** reimagine the statusline chips and pin a one-line fleet strip ([7841cab](https://github.com/tankdonut/torus/commit/7841cabea7f84375ae7ff140995056256c0ed8d5))
* **extensions:** render the goal chip in the prefix:state style ([6b8fa83](https://github.com/tankdonut/torus/commit/6b8fa83b7fdf9d4d91dbb24c78566f7b25ea55ee))
* **extensions:** render the todo chip in the prefix:state style ([3ac6656](https://github.com/tankdonut/torus/commit/3ac6656e9b681edd92c92493ff17efb21b346bca))
* **extensions:** route wake-marker clicks per line to the agent's fleet transcript ([19be9a8](https://github.com/tankdonut/torus/commit/19be9a895a3183e7e8d13ff3681f606ab868fe50))
* **extensions:** space the status dock off the input box ([e24b5a4](https://github.com/tankdonut/torus/commit/e24b5a41197bcc8c32296f1f0cda7b3a1254ef70))
* **extensions:** wrap the torus statusline chips instead of truncating ([b7ecc29](https://github.com/tankdonut/torus/commit/b7ecc2925b8facd2867d63c9aba4f9a7c86a002a))
* **site:** copy buttons on every markdown code fence ([68977fd](https://github.com/tankdonut/torus/commit/68977fdddcf0c1436b1bd3f7ce7688d58864f0fe))
* **site:** glyph theme toggle at the far right of the header ([254e71e](https://github.com/tankdonut/torus/commit/254e71efe272e4d2bdbe72718f6424903d239ca8))
* **site:** theme toggle with system-follow default ([fb61a29](https://github.com/tankdonut/torus/commit/fb61a2914252f823f6bade053fd50e1fa3892483))
* teach the scratch and state dir convention in agent prompts ([536b2e4](https://github.com/tankdonut/torus/commit/536b2e4f89383d6f14474972b940b8b34f23c69c))


### Bug Fixes

* replace the project LSP config with an asdf biome pin ([21808da](https://github.com/tankdonut/torus/commit/21808da0b1367216c31f80043f6bbac02da1fb8c))
* **scripts:** assert the generated payload lock matches the payload manifest ([92f3159](https://github.com/tankdonut/torus/commit/92f31597d47ee13c2a63e0af38fbf35ccdf379f0))
* **site:** keep the release version in the navbar on every page ([d445c82](https://github.com/tankdonut/torus/commit/d445c820cdcfca5bce9f8207ad7ada31a64f8ce2))
* **site:** recapture the TUI scenes for the statusline redesign ([d574fe7](https://github.com/tankdonut/torus/commit/d574fe74df40fdb09a8a1dacbcb2928f71d417f6))
* **skills/automode-setup:** name both scratch classes in the trust profiles ([2e9387e](https://github.com/tankdonut/torus/commit/2e9387ef4fd529873fc4c29da0bda334dc27b8cc))
* **skills/torus-research:** let wide report tables shrink instead of scrolling horizontally ([64fc4dc](https://github.com/tankdonut/torus/commit/64fc4dcba8753b0df849deebe3901bc37c369ba8))

## [0.19.0](https://github.com/tankdonut/torus/compare/v0.18.0...v0.19.0) (2026-11-01)


### Features

* **extensions/memory:** re-evaluate memory injection at prompt boundaries ([303afc5](https://github.com/tankdonut/torus/commit/303afc53dfe339db8f04b168b038cbc921edb7b6))
* **extensions/memory:** redact credential shapes before writing memories ([2d51a5d](https://github.com/tankdonut/torus/commit/2d51a5df19290ac6000ecb0b00b26d27445f6834))
* **extensions/work:** accept closed-with-gap checkbox rows in the work gate ([a799f48](https://github.com/tankdonut/torus/commit/a799f4816dd5c7ed07b50b515ae4282db6bc77ef))
* **runtime:** boot the bundled engine offline from the embedded tree ([42b1706](https://github.com/tankdonut/torus/commit/42b1706d6fc0adffbba8006b572b021e41c65d27))
* **scripts:** generate payload-native lock at build ([677735c](https://github.com/tankdonut/torus/commit/677735c9d487a68a0090e3d2b331978dc135c29b))
* **scripts:** pack the payload dependency tree into the binary ([ab45f8a](https://github.com/tankdonut/torus/commit/ab45f8a68e0f409124457abce3f8aed896814157))
* **skills/torus-plan:** verdict line, interview override, incremental draft ([3a7c0e8](https://github.com/tankdonut/torus/commit/3a7c0e8bd07c0b947cd1bea6050a4a0efe40b357))
* **skills/torus-roadmap:** add long-horizon roadmap skill with grammar linter ([ac693d4](https://github.com/tankdonut/torus/commit/ac693d4dddb06a2a2f9502287073464e754566bc))
* **skills:** teach torus-execute blocked-task closure and verification probes ([4d149eb](https://github.com/tankdonut/torus/commit/4d149eb1f143e0704be0f78a15f76c5cc146aaae))


### Bug Fixes

* **container:** install the baked payload from its generated lock ([25600d2](https://github.com/tankdonut/torus/commit/25600d285bc5ed7ecb201f7ebabc12a9d72245a1))
* **container:** pin base images by digest and verify the ast-grep download ([9cfdf21](https://github.com/tankdonut/torus/commit/9cfdf217be648b1f8fb7e2bb153784391c56feed))
* **extensions/memory:** skip dream and reflection in one-shot sessions ([3c4459c](https://github.com/tankdonut/torus/commit/3c4459cfa95610ddecbccd5819ff18992a6182fe))
* **extensions/notify:** render wake-batch delegation completions like result markers ([76c8302](https://github.com/tankdonut/torus/commit/76c83022cf0ac289da44115c6aa49c7b2d71c87a))
* **extensions/registry:** drop markers when the session ctx is stale ([be8210a](https://github.com/tankdonut/torus/commit/be8210a407a673ede4af1d359d07ba0671983c46))
* **extensions/worktrees:** rename worktree_merge mainBranch to integrationBranch ([565e0ed](https://github.com/tankdonut/torus/commit/565e0eddef9a97693bbc3a59f6916c86157c00e1))
* **extensions:** key delegation records on the canonical project dir ([69aafc1](https://github.com/tankdonut/torus/commit/69aafc1128823366fb657e199b13e119aadeb4f9))
* keep the git-install channel working without dev dependencies ([aafcbd4](https://github.com/tankdonut/torus/commit/aafcbd479a2de3a0de625cd5617248919852acd0))
* **runtime:** install the payload engine from its lock ([1331277](https://github.com/tankdonut/torus/commit/13312774c3402b9866412f7901822d310098e348))
* **runtime:** verify the extracted payload at every start ([e0ce974](https://github.com/tankdonut/torus/commit/e0ce974704987a197ba070fe4fdeb0f3e75991af))
* **skills/torus-roadmap:** enforce lane-section and decision-row grammar, pin linter checks ([c67093f](https://github.com/tankdonut/torus/commit/c67093f7b91f981d20a9c3f2b415677ac8d695ce))
* stop shipping the cooldown-clearing payload .npmrc ([5111fd0](https://github.com/tankdonut/torus/commit/5111fd04edc38ad8b2086b779b76bb336c1909b9))

## [0.18.0](https://github.com/tankdonut/torus/compare/v0.17.0...v0.18.0) (2026-10-30)


### Features

* add opt-in member mail CLI for team members ([f29429f](https://github.com/tankdonut/torus/commit/f29429f51ae2fa68175dd287b16f972c795ca44b))
* **extensions/roster:** add background mode to torus_delegate ([e74cdba](https://github.com/tankdonut/torus/commit/e74cdba7f9d4340ac990707f9dceabb2d70a5fcb))
* **extensions/team:** add background mode to fanout and chain ([005ba53](https://github.com/tankdonut/torus/commit/005ba533a16933a83f80c479e71419ecabcf484c))
* **extensions/team:** surface mailbox rewrites and log mail receipts ([d07fb12](https://github.com/tankdonut/torus/commit/d07fb12ba845c969e2e3c60ea9ebf6ade2f2a5ae))
* **extensions/team:** teach members to sign hand-written mailbox appends ([68304e1](https://github.com/tankdonut/torus/commit/68304e17b2bb2d8b728d05c97b312b315d9083cc))
* **extensions:** add roster.delegateBackground knob ([56a540f](https://github.com/tankdonut/torus/commit/56a540fa5ba56d187cac6424651be3ebf8283859))
* **extensions:** add torus_results to read finished delegation outputs ([740874d](https://github.com/tankdonut/torus/commit/740874d692234dea5bc474f1f2bb3f1ff5884102))
* **extensions:** advise when to use background delegations ([450194d](https://github.com/tankdonut/torus/commit/450194d49622c4bc2a48c3ed3d591655985dbe40))
* **extensions:** blink active input cursors ([e682b3f](https://github.com/tankdonut/torus/commit/e682b3fcb1a56e843d1ec563fa14a94cdb3f87ae))
* **extensions:** hold the cursor solid while typing ([e7cb95e](https://github.com/tankdonut/torus/commit/e7cb95e4405527600084ae97f22bcc008d2ee74b))
* **extensions:** stop cursor blinking while the terminal window is unfocused ([aae7be2](https://github.com/tankdonut/torus/commit/aae7be20a485becdc13af16e0d376a974921fb4c))
* notify dependent assignees when a task unblocks ([516a2ae](https://github.com/tankdonut/torus/commit/516a2aed698982c8f9b9c2600f5266f2fc8284bb))
* **skills/torus-research:** link citations to an inlined sources appendix ([ccdd417](https://github.com/tankdonut/torus/commit/ccdd417d3b78c5c6be9a36d703809d5cc0973e50))
* **skills/torus-research:** redesign the report dossier and redact internal paths ([8c16f97](https://github.com/tankdonut/torus/commit/8c16f97f4e6259253ce921fc021585d5894b0ec3))


### Bug Fixes

* **deps:** clear vulnerable transitive deps, prune stale overrides ([1a0ed5c](https://github.com/tankdonut/torus/commit/1a0ed5c8696853dd30dd09f84c28863d987b33a3))
* **extensions/ask:** draw dialog input cursor as a full-width block ([d740acd](https://github.com/tankdonut/torus/commit/d740acdb6c4f381b3083f1d1ade57421b6764b37))
* **extensions/browser:** let fleet detail pages scroll to the transcript start ([f881cf7](https://github.com/tankdonut/torus/commit/f881cf7bf17b8637f35978cfe6fe0e2f76d370a6))
* **extensions/guards:** block truncating and destructive writes to team mailboxes ([1d0e2fa](https://github.com/tankdonut/torus/commit/1d0e2fa79154ba867ec2f1d10b9297cff1d07b80))
* **extensions:** flush pending wake markers as one batch when a run settles ([d2527a6](https://github.com/tankdonut/torus/commit/d2527a640f7aca4c3d244b2d871e2841f770e82d))
* **extensions:** match the focus-out sequence so blur actually stops the blink ([e8ff3ab](https://github.com/tankdonut/torus/commit/e8ff3ab6ec0fd572a22c733482b1b190bec11a54))
* **extensions:** observe focus events where the engine can't hide them ([669ab7f](https://github.com/tankdonut/torus/commit/669ab7fcfd73455629dcecfd11428874ad55a337))
* **extensions:** read delegation results back in full from the log ([157d964](https://github.com/tankdonut/torus/commit/157d96495318e277a3bddda1c276af7c195b4a2e))
* **extensions:** render fleet rows identically in strip and alt+t browser ([3d68d1d](https://github.com/tankdonut/torus/commit/3d68d1d57544a635a6d5f856c44b58cf18eb04b3))
* **memory:** gate profile tool writes and label the injected block ([a4eb345](https://github.com/tankdonut/torus/commit/a4eb345a0c9de580e45d5566180275f747f6b733))
* **memory:** keep the user profile a model of the user ([b60ad3a](https://github.com/tankdonut/torus/commit/b60ad3a84ab649a60c244da846beb2fb2711f528))
* **site:** give dot separators side margin ([36fd7fe](https://github.com/tankdonut/torus/commit/36fd7fe109255244ce182eb05d8822a0dda425df))
* **site:** space hero and footer note separators ([e7e0f9a](https://github.com/tankdonut/torus/commit/e7e0f9aa7546a43def8d701b21af16fce51e61de))

## [0.17.0](https://github.com/tankdonut/torus/compare/v0.16.0...v0.17.0) (2026-10-26)


### ⚠ BREAKING CHANGES

* read every config section from config.json only
* remove the legacy work and teams stores
* remove legacy state fallbacks from leaf modules and delegation logs

### Features

* per-model delegation concurrency caps for parallel delegations ([5fb6c7c](https://github.com/tankdonut/torus/commit/5fb6c7cec6dea184e0a5b9b781dc2eb5e51e83a4))
* **scripts:** add cold-start startup bench ([afa66f4](https://github.com/tankdonut/torus/commit/afa66f42764292b560a5d18b470f7ae398dd0de6))
* **site:** add 404 page and llms.txt ([eebc9b3](https://github.com/tankdonut/torus/commit/eebc9b30513ff36e7e884665c0e8a32851e70645))
* **site:** add astro site skeleton ([0eaa2b1](https://github.com/tankdonut/torus/commit/0eaa2b192fc505fd90991d88251f179538cfc280))
* **site:** capture team mode instead of the raw delegation log ([b158bd2](https://github.com/tankdonut/torus/commit/b158bd2e6331877bd83b448fe6266afcc03fba7b))
* **site:** deploy docs site to github pages ([96cfb83](https://github.com/tankdonut/torus/commit/96cfb834dc8590c605dcafd79f884042fe832947))
* **site:** derive repo facts from git at build time ([1aab780](https://github.com/tankdonut/torus/commit/1aab7800ce141aeaf57edb307643ed94b9d96b02))
* **site:** editorial landing page ([cd0a802](https://github.com/tankdonut/torus/commit/cd0a8023e2d16963d412e174d169834c45ba0327))
* **site:** numbered-section design system ([edc4cb7](https://github.com/tankdonut/torus/commit/edc4cb735a901f3f4ea87ef2e2a77f5ec380e9ef))
* **site:** re-imagine the landing around the TUI's own visual language ([874c9a3](https://github.com/tankdonut/torus/commit/874c9a3cb2932f12d2062579877a3b8fab781e2d))
* **site:** re-imagine the landing in the terminal's own palette ([4c5da18](https://github.com/tankdonut/torus/commit/4c5da18ef4e2980ef62ffb672418d6420b481082))
* **site:** render real TUI captures on the landing ([3c48dfc](https://github.com/tankdonut/torus/commit/3c48dfcd1520139df2493ebfca8310b4c1f4c446))
* **site:** render the user-facing docs in place ([faf18bb](https://github.com/tankdonut/torus/commit/faf18bb937b5932c1365ebb24cd19662a6a7262e))
* **site:** rework the landing around live captures and repo facts ([7903216](https://github.com/tankdonut/torus/commit/7903216a95788675380d2cf0241ff1f5d75391b0))
* **skills:** add site-design skill ([90a86d3](https://github.com/tankdonut/torus/commit/90a86d33f360f0a6779eb098bbe391bdec539cd3))


### Bug Fixes

* correct the make.sh check help text ([b00598b](https://github.com/tankdonut/torus/commit/b00598b2e1adb9cbb48695bdfd557dd6d8beab66))
* **extensions/astgrep:** run sg asynchronously and memoize the PATH probe ([33e7424](https://github.com/tankdonut/torus/commit/33e742464d3684f0d87819c76f6db150f2c6f09d))
* **extensions/automode:** read only the audit log tail for denials ([500073d](https://github.com/tankdonut/torus/commit/500073df573f116521b3699f8cfe3d6fb83b6125))
* **extensions/config:** memoize config file loads by mtime ([e5ed315](https://github.com/tankdonut/torus/commit/e5ed31532552edfcd8e31a2398f337e4dc389ae1))
* **extensions/doctor:** run checks concurrently and memoize PATH probes ([9d7d93a](https://github.com/tankdonut/torus/commit/9d7d93a6617279c877971996929219aa55a59287))
* **extensions/hashline:** run the formatter asynchronously and index rebase lookups ([408d74d](https://github.com/tankdonut/torus/commit/408d74d7cf28093e94cf123fecad9e8718c0e9c4))
* **extensions/memory:** cache parsed entries and run store setup once ([dadd03b](https://github.com/tankdonut/torus/commit/dadd03b4933099dd795c967ff486d738e58470ce))
* **extensions/monitor:** run monitor checks asynchronously ([46431dd](https://github.com/tankdonut/torus/commit/46431dd04ad8870198d0aeb85935e5d2c6773b12))
* **extensions/osnotify:** send toasts without blocking the event loop ([3d68aeb](https://github.com/tankdonut/torus/commit/3d68aeb732e40de48ee3642ab0605597d0f03e9b))
* **extensions/registry:** run delegation pane and telemetry lifecycle asynchronously ([e799322](https://github.com/tankdonut/torus/commit/e799322e2dd94de706fe6473fb762902532bd8f3))
* **extensions/sessions:** budget session search scans and memoize session lookups ([e7a435f](https://github.com/tankdonut/torus/commit/e7a435ff6810dbed9a0157db2182b2bd7eba7f50))
* **extensions/team:** poll mailbox deltas and lock tasks without blocking ([4282952](https://github.com/tankdonut/torus/commit/428295296fcba26babdf45e917497bbfdb331ca2))
* **extensions/ui:** memoize the banner version lookup ([8d9b772](https://github.com/tankdonut/torus/commit/8d9b772bb65770e3f7be4a8b0484d3332f3b5930))
* **extensions/work:** cache the active-work lookup and read only the ledger tail ([fd1251a](https://github.com/tankdonut/torus/commit/fd1251a7ad8abe65a044595449decb7845f748ef))
* **extensions/work:** describe the actual slug resolution tiers ([6237687](https://github.com/tankdonut/torus/commit/6237687ce3ba109089d35e1787fc7a4a718fd370))
* **extensions/worktrees:** halve the merge preamble git rounds ([f38ca61](https://github.com/tankdonut/torus/commit/f38ca616faffceec993d71a8e6cd0ed7c47cdfac))
* **extensions:** cache the write-target disk read across guards ([7edd925](https://github.com/tankdonut/torus/commit/7edd92533229bafd966288f7c783242c50e16178))
* **extensions:** parse transcripts incrementally in the fleet view ([67d6695](https://github.com/tankdonut/torus/commit/67d6695a65ab1a7fb9eca43d406d56b032914c2d))
* resolve the biome language server from the repo-local install ([9d44b32](https://github.com/tankdonut/torus/commit/9d44b3238ec86800c60de9bd1a8715913193dd24))
* **runtime:** cache the engine pin probe and skip reinstalls when deps are unchanged ([6e34268](https://github.com/tankdonut/torus/commit/6e342683f79bfb6b4bac833b5bc2291ceada9653))
* **site:** copy shell commands without the prompt ([0d7c9d6](https://github.com/tankdonut/torus/commit/0d7c9d6d6b50b16357fbd7d64c6e9c3165914f83))
* **site:** give doc pages a wide shell ([f36bb14](https://github.com/tankdonut/torus/commit/f36bb14064aa934f770c6cb87228cc4ba7ba7ab2))
* **site:** let the hero lede fill the landing shell ([56ce2b3](https://github.com/tankdonut/torus/commit/56ce2b3237894af1bca00f76824f48c83a682104))
* **site:** point header links at the site base ([256e642](https://github.com/tankdonut/torus/commit/256e64201626c8a175f62e781d886e8e8ca8caf2))
* **site:** render the live captures at one uniform width ([b6626dd](https://github.com/tankdonut/torus/commit/b6626ddfd5fff0415e862f11cff2ea524cbf5352))
* **site:** reuse the harness banner mark for the favicon ([c1c7c24](https://github.com/tankdonut/torus/commit/c1c7c24386c671245b47fb9e1b13c0810131644f))
* **site:** space headings after tables ([331ad4c](https://github.com/tankdonut/torus/commit/331ad4cca0390b083389fd0770bdac15cc89e7b8))
* **site:** widen the landing shell ([a29d4ad](https://github.com/tankdonut/torus/commit/a29d4ad9737089e0c73ce1a3453c51c857d63570))


### Code Refactoring

* read every config section from config.json only ([930d6a3](https://github.com/tankdonut/torus/commit/930d6a3f15852bea9669421b78bbcaf42d46f2d1))
* remove legacy state fallbacks from leaf modules and delegation logs ([4aafa08](https://github.com/tankdonut/torus/commit/4aafa08fc22a9937b2bb4c3eaef0e730a563e3ad))
* remove the legacy work and teams stores ([936b567](https://github.com/tankdonut/torus/commit/936b567ffae971402db2ee88528924056f2ccbc6))

## [0.16.0](https://github.com/tankdonut/torus/compare/v0.15.0...v0.16.0) (2026-10-25)


### Features

* add /automode setup apply and the automode-setup skill ([e13256e](https://github.com/tankdonut/torus/commit/e13256e33df3d21e978940b0dac0e99cdde56163))
* add project-level config with tightening-only automode ([6aaadeb](https://github.com/tankdonut/torus/commit/6aaadeb61873783543373cd4f0d5a27f687b6fad))
* add startup-only bypassPermissions mode disabling all guards ([5ec9002](https://github.com/tankdonut/torus/commit/5ec9002387d1225f5b66abd139fa587d9d3e6d82))
* add torus config status and migrate ([05af322](https://github.com/tankdonut/torus/commit/05af3229db0c28551e1c87d65f69751a84ded38e))
* **extensions/ask:** navigate between questions with arrows and clicks ([c62ef19](https://github.com/tankdonut/torus/commit/c62ef19017bec7e0884bc5b7973b72a2c9d9b2ab))
* **extensions/automode:** add command rules policy and ask floor ([e9ac4b5](https://github.com/tankdonut/torus/commit/e9ac4b5bac2ff27137c65bd5ebdff3699cead9fb))
* **extensions/automode:** add decision-model client with classifier fallback ([79c95ff](https://github.com/tankdonut/torus/commit/79c95ff9f98e993854d724d8bac4f8966e49d389))
* **extensions/automode:** add judge guidance and classifyAllShell to the rules file ([e278171](https://github.com/tankdonut/torus/commit/e278171adde97c5c7f0bd0fbd8f78481e4743458))
* **extensions/automode:** add mode config, rules loading, and audit log ([11e9c1f](https://github.com/tankdonut/torus/commit/11e9c1f01cfa72ea90187c83f9cfaaa550934e4b))
* **extensions/automode:** add the /automode setup wizard ([ecf112c](https://github.com/tankdonut/torus/commit/ecf112cbd689f2bd5cd5f435f1734bfb3a2160e7))
* **extensions/automode:** add the softDeny tier with a since-last-ask intent window ([7aee847](https://github.com/tankdonut/torus/commit/7aee847551c0a227aed5e6821b5d7c9753b293b1))
* **extensions/automode:** default the permission mode from the unified config ([31d36fe](https://github.com/tankdonut/torus/commit/31d36fef88b3285a14123fac47e6251b3f2ab78a))
* **extensions/automode:** judge the critical floor and sub-shells instead of asking ([6df8fcc](https://github.com/tankdonut/torus/commit/6df8fcc924f3b8fa2fd124b3eb16383ab9c5c51f))
* **extensions/automode:** judge with the fast model chain by default ([b8a02e5](https://github.com/tankdonut/torus/commit/b8a02e5eea0658418efe90006e85d732e95d60ac))
* **extensions/automode:** read rules from the unified config ([ce54175](https://github.com/tankdonut/torus/commit/ce541757447d292571dcae5714a86863fd8580d0))
* **extensions/automode:** scope the audit log to the project state dir ([cc584b2](https://github.com/tankdonut/torus/commit/cc584b2b3567561e874b3e6e7889cbc274c0035c))
* **extensions/automode:** wire LLM-classified bash auto-approval ([3926b93](https://github.com/tankdonut/torus/commit/3926b93a21509325328e75eb48d1cd1abd464429))
* **extensions/config:** add unified config loader and precedence kernel ([512fd62](https://github.com/tankdonut/torus/commit/512fd627a934c2c00a3dbd9d4eae8065781b38ca))
* **extensions/providers:** read model chains from the unified config ([2c848a6](https://github.com/tankdonut/torus/commit/2c848a64f8081cc5f5358f5c3f3e3bc78e9a8d29))
* **extensions/worktrees:** add teardownCommand to worktree_merge ([73b156d](https://github.com/tankdonut/torus/commit/73b156db607208f298b189c780094bb13ae02388))
* **extensions:** read serve and keywords config from the unified config ([3cb83af](https://github.com/tankdonut/torus/commit/3cb83af93bfdbabf5f45eed1e30946e5cef4c491))
* **extensions:** read tunable knobs from the unified config ([5fa7303](https://github.com/tankdonut/torus/commit/5fa7303ea627f2eccd2277f08ff3ea5d4af5fd19))
* **runtime:** add --permission-mode launcher flag ([2f8e014](https://github.com/tankdonut/torus/commit/2f8e014cdd22550eeaab36598f14271abc726bbd))
* show the permission mode as a statusline chip ([f94e78c](https://github.com/tankdonut/torus/commit/f94e78c25ee47bad7bfc75db2e6499ca7229c042))
* **skills/automode-setup:** add trust profiles that seed drafts and boundary prose ([de3a45a](https://github.com/tankdonut/torus/commit/de3a45a4bdcd248e5e202eb60206c2b733b6d7b9))


### Bug Fixes

* **deps:** patch vulnerable transitive dependencies (body-parser, fast-uri, ip-address, undici, zod) ([a281c53](https://github.com/tankdonut/torus/commit/a281c53c59e53a5b5c796d5bbfe0e4b9c45199ed))
* **extensions/approval:** read the approval toggle from the unified config ([b692e93](https://github.com/tankdonut/torus/commit/b692e93d85e6c1d9301b9e87e8cdefc05a4388e1))
* **extensions/automode:** name the real decision model in /automode status ([e38d4dd](https://github.com/tankdonut/torus/commit/e38d4ddb116782515755dd7434648882c8683760))
* **extensions/automode:** resolve torus-home paths, add startup notice ([7673737](https://github.com/tankdonut/torus/commit/76737375d178e9718fe51fa238e5fca5794364f0))
* **extensions/config:** narrow the serve section description to what config sources ([6748bbe](https://github.com/tankdonut/torus/commit/6748bbe5bbe844fa7a76a5c92dc3f0d4fd30415b))
* **extensions/config:** resolve the config CLI home through fsutil ([caa0ff9](https://github.com/tankdonut/torus/commit/caa0ff90b1155ebca2278bba33dbe658a49d6aad))

## [0.15.0](https://github.com/tankdonut/torus/compare/v0.14.0...v0.15.0) (2026-10-22)


### Features

* accumulate overhead-bench runs in a versioned sidecar history ([75c71f0](https://github.com/tankdonut/torus/commit/75c71f040de69491fccb924e2c9420ec201986f0))
* **acp:** forward engine compaction events as session-update notices ([aa068f6](https://github.com/tankdonut/torus/commit/aa068f6fe51af4ee00f75113636d10567893ae41))
* add a host-side ssh signing relay for sandboxed git commits ([868ee49](https://github.com/tankdonut/torus/commit/868ee4967fcf2715c0e382ef03741ad5e335ce98))
* add a TORUS_SANDBOX_DEFAULT trial knob for default-on sandboxing ([c83ddbb](https://github.com/tankdonut/torus/commit/c83ddbb358d98a48173cf29b3c2bb092ef876220))
* add a two-layer sandbox policy module read from pi settings ([992b623](https://github.com/tankdonut/torus/commit/992b623441ce78aa0c608a9b440625fffaf6a129))
* add live context-usage statusline chip to the compact extension ([5c80107](https://github.com/tankdonut/torus/commit/5c80107ea5a8c166501b9f3eb2950a8f629e4b2b))
* always-on custom answers, discuss row, and preview panes in torus_ask ([6ba0d0f](https://github.com/tankdonut/torus/commit/6ba0d0fbc433acdecfa1024ae68d0b4855907513))
* classify sandbox denial errors with remedies in annotations ([44e174e](https://github.com/tankdonut/torus/commit/44e174ef645800e5605abcb37c04c4b6712e4441))
* **deps:** Update engine to v1.4.0 ([#73](https://github.com/tankdonut/torus/issues/73)) ([cc70a92](https://github.com/tankdonut/torus/commit/cc70a9256df62808b3a59ffe16ed383f1724c473))
* **extensions/ask:** render the ask dialog inline in the editor slot ([5989087](https://github.com/tankdonut/torus/commit/59890873c5dfb25e034e7cf24b518775e5ffaa2b))
* **extensions:** add platform support gate for extension loading ([5c16ecc](https://github.com/tankdonut/torus/commit/5c16ecc3cb2b11deaae21e378542e2a3332e065b))
* **extensions:** declare cross-platform support for core extensions ([1ad5886](https://github.com/tankdonut/torus/commit/1ad5886fc7227c55206b1b9f9459d2356ba02379))
* **extensions:** declare platform support for interactive, monitor, notify ([446ac9f](https://github.com/tankdonut/torus/commit/446ac9fd541ccde92d7d26e6e2e3e3d034d242de))
* **extensions:** declare platform support for memory, worktrees, sandbox ([0c9af5e](https://github.com/tankdonut/torus/commit/0c9af5e00b37c39f9b7877e6b898d7608cc69ba4))
* **extensions:** declare platform support for tool-surface extensions ([a741076](https://github.com/tankdonut/torus/commit/a741076cb16cd7397b4b408e908b9d54c3878e7c))
* **extensions:** report platform support decisions in /doctor ([b5414ae](https://github.com/tankdonut/torus/commit/b5414ae7cde12ac3fdca75ae2ce2566f0d68903c))
* fold goal/work/todo/memory context into compaction summaries ([a7a391d](https://github.com/tankdonut/torus/commit/a7a391dfc385543ac1eca9bfe676f5e9dc23efd9))
* grant sandbox network and install writes per command, honor exemptions and env prefixes ([5794fec](https://github.com/tankdonut/torus/commit/5794fec69476486d1507d28e1abc0cdfe7838b1e))
* key per-project state on the canonical checkout so worktrees share trust ([bd4be0c](https://github.com/tankdonut/torus/commit/bd4be0cfa1733f07495ca29fa56c73d7ffa79173))
* lead bench reports with an overhead summary vs the prior release ([3788666](https://github.com/tankdonut/torus/commit/3788666aa16b244ed7cf3db2835d0a41797d7000))
* merge todowrite against the stored list so completed todos survive rewrites ([ce1fcd4](https://github.com/tankdonut/torus/commit/ce1fcd48ff278bb9e20120e1d3a8768a1a38f4fd))
* pre-create sandbox writable roots and give each session a private tmpdir ([9d1bd91](https://github.com/tankdonut/torus/commit/9d1bd910fdfb87e0a46f523d40bf0edcbf39d897))
* wire the sandbox policy layer, trusted-host seeding, and AWS hosts into the config build ([f84120c](https://github.com/tankdonut/torus/commit/f84120cc92a2bd6f23faa2d35cc4aa7e3aa1673e))
* wire the sign relay into sandboxed sessions and seed git signing config ([43c8330](https://github.com/tankdonut/torus/commit/43c83304a3b7215efa0ba7c0abb059900fd19bc5))


### Bug Fixes

* attribute background dreamer runs to their session so resumes restore the fleet ([e3d7900](https://github.com/tankdonut/torus/commit/e3d79006e04dc1623abd9a779523ce2e861f6139))
* auto-close fully-completed todo lists so the next write starts fresh ([ac37825](https://github.com/tankdonut/torus/commit/ac3782519da1f22056d5f87d7a62d247529e0cca))
* **deps:** update dependency @anthropic-ai/sandbox-runtime to v0.0.81 ([#69](https://github.com/tankdonut/torus/issues/69)) ([ac15476](https://github.com/tankdonut/torus/commit/ac15476a936741e152a708fb1bf15b7268fb7028))
* **deps:** update dependency pi-web-access to ^0.43.0 ([#70](https://github.com/tankdonut/torus/issues/70)) ([418f457](https://github.com/tankdonut/torus/commit/418f4578fc6883a08776eb292bb083d0a0c27a27))
* **extensions/interactive:** make the PTY dialog safe for prompt frameworks ([a2ae0f7](https://github.com/tankdonut/torus/commit/a2ae0f7c56a70bed4fe94ed1cb988d2b3a03cdc0))
* **extensions/work:** refuse plans filed under a foreign project state key ([359b9b3](https://github.com/tankdonut/torus/commit/359b9b3ecf1921acbcc4bf929864ce4700ad5735))
* **extensions/worktrees:** surface worktree setup failures instead of implying success ([469a1f7](https://github.com/tankdonut/torus/commit/469a1f7041035a206a448266c8a229589e6e2146))
* key state-dir expectations on the canonical project and guard cross-home pins ([1d39518](https://github.com/tankdonut/torus/commit/1d395187ebf510dc5fc874917a1c9dca436fe178))
* report fleet-view stops as interrupted instead of failures ([a89c79b](https://github.com/tankdonut/torus/commit/a89c79bba713ce57d4850dadbb496dafe2a5154a))
* **tests:** scrub git hook env from spawned git commands ([abdb555](https://github.com/tankdonut/torus/commit/abdb5559523757c3307224a0d61f131297ccecc1))

## [0.14.0](https://github.com/tankdonut/torus/compare/v0.13.0...v0.14.0) (2026-10-17)


### ⚠ BREAKING CHANGES

* TORUS_OCGO_API_KEY and TORUS_OCGO_BASE_URL are ignored; authenticate the tail fallback with /login opencode-go or OPENCODE_API_KEY.

### Features

* drop the custom opencode-go registration for the engine's built-in provider ([4c10926](https://github.com/tankdonut/torus/commit/4c10926d3240275e968fe38946f0b4ceaee47eae))
* give the startup banner a torus wordmark and mark ([51489da](https://github.com/tankdonut/torus/commit/51489daf4cf267a455c5c3cc15809b5c9336e614))
* print torus-native help for --help and the serve/acp-agent subcommands ([31819d5](https://github.com/tankdonut/torus/commit/31819d591ef6aca80a45b8e4f05fd6e8564dc214))
* replace the startup banner with a torus-branded header ([d4b0ebd](https://github.com/tankdonut/torus/commit/d4b0ebd3ca814e27d584ff6ee98bac8be27bc8dc))


### Bug Fixes

* **deps:** update dependency @anthropic-ai/sandbox-runtime to v0.0.80 ([#59](https://github.com/tankdonut/torus/issues/59)) ([55c2bca](https://github.com/tankdonut/torus/commit/55c2bcaa9d2fc55e60e5d37da91578a391ceffbd))
* **deps:** update dependency pi-web-access to ^0.42.0 ([#62](https://github.com/tankdonut/torus/issues/62)) ([d62f737](https://github.com/tankdonut/torus/commit/d62f737334a73836ee606264fc078faaf8a68b1e))
* look_at refuses red on models without image input ([044fed6](https://github.com/tankdonut/torus/commit/044fed6571b6aa9ce9f0b8c51e12466dffb28f86))

## [0.13.0](https://github.com/tankdonut/torus/compare/v0.12.0...v0.13.0) (2026-10-16)


### Features

* **deps:** Update dependency @earendil-works/pi-tui to v1.3.0 ([#57](https://github.com/tankdonut/torus/issues/57)) ([bdc0890](https://github.com/tankdonut/torus/commit/bdc089033f70e6dd18ec43831d9646900953e73a))

## [0.12.0](https://github.com/tankdonut/torus/compare/v0.11.1...v0.12.0) (2026-10-16)


### Features

* **deps:** Update dependency @earendil-works/pi-ai to v1.3.0 ([#54](https://github.com/tankdonut/torus/issues/54)) ([0e5a798](https://github.com/tankdonut/torus/commit/0e5a798190e8aaae1e3e1174cd66404bdb495dc7))
* **deps:** Update dependency @earendil-works/pi-coding-agent to v1.3.0 ([#55](https://github.com/tankdonut/torus/issues/55)) ([b2e5da2](https://github.com/tankdonut/torus/commit/b2e5da2eb3cd290f2c1bf54e58a5c4cabc04482b))
* **deps:** update dependency pi-web-access to v0.41.0 ([#53](https://github.com/tankdonut/torus/issues/53)) ([77e7d68](https://github.com/tankdonut/torus/commit/77e7d6889303cd7f4deb1c6fa5f87595e8432847))

## [0.11.1](https://github.com/tankdonut/torus/compare/v0.11.0...v0.11.1) (2026-10-14)


### Bug Fixes

* override transitive katex and smol-toml to patched versions ([c96b7f9](https://github.com/tankdonut/torus/commit/c96b7f9b4181f71720432d0b1dbe5a1075da0257))

## [0.11.0](https://github.com/tankdonut/torus/compare/v0.10.1...v0.11.0) (2026-10-13)


### ⚠ BREAKING CHANGES

* **deps:** Update dependency @earendil-works/pi-tui to v1.2.0
* **deps:** Update dependency @earendil-works/pi-coding-agent to v1.2.0

### Features

* **deps:** Update dependency @earendil-works/pi-ai to v1.2.0 ([df09bf0](https://github.com/tankdonut/torus/commit/df09bf0a07dd2c06e2f463ca779913ecc9900e00))
* **deps:** Update dependency @earendil-works/pi-coding-agent to v1.2.0 ([b8c62a5](https://github.com/tankdonut/torus/commit/b8c62a544c7100db7d356dd6047629ea2cce7e1a))
* **deps:** Update dependency @earendil-works/pi-tui to v1.2.0 ([e7e16e7](https://github.com/tankdonut/torus/commit/e7e16e73d192e046e6e2decf711b7d084426ae03))


### Bug Fixes

* **deps:** update dependency pi-web-access to ^0.40.0 ([7a97c0d](https://github.com/tankdonut/torus/commit/7a97c0d31a43b58c7a9977187558326bf652c584))

## [0.10.1](https://github.com/tankdonut/torus/compare/v0.10.0...v0.10.1) (2026-10-12)


### Bug Fixes

* **monitor:** say monitors stop themselves in tool feedback ([462ac3b](https://github.com/tankdonut/torus/commit/462ac3b50fd2167d0d88c420b6bff939a8746c13))
* statusline chip showed a stale model after persona switches ([8598cc4](https://github.com/tankdonut/torus/commit/8598cc441cc6cabec71f5409eedbd2c26e473b1f))
* **team:** flag failed fan-out and chain runs as tool errors ([a8c4437](https://github.com/tankdonut/torus/commit/a8c4437a0c2cedce931a76af23bf1643e81d3ba5))

## [0.10.0](https://github.com/tankdonut/torus/compare/v0.9.0...v0.10.0) (2026-10-11)


### ⚠ BREAKING CHANGES

* messages containing ultrawork or hyperplan no longer switch execution modes; use deepwork or blueprint.

### Features

* add systematic-debugging skill and confidence-gated security lens ([4e6de5f](https://github.com/tankdonut/torus/commit/4e6de5fdb4423d66b5d520800f40e9167e1bc9ca))
* add the technical-writing skill ([b41844e](https://github.com/tankdonut/torus/commit/b41844e012763c8a74623b90c472337beece3fdf))
* rename session keyword gates to deepwork and blueprint ([49257b8](https://github.com/tankdonut/torus/commit/49257b8022657416e9e31be4b8770c89c807d9e2))
* technical-writing defers to repository style guides ([4131c2a](https://github.com/tankdonut/torus/commit/4131c2ae89e384d0344446bbae05b72be58e9521))


### Bug Fixes

* fleet steer input can no longer trap the footer off screen ([df27744](https://github.com/tankdonut/torus/commit/df2774423989054dbb4c517197808cfad7c054a2))
* fleet view stays operable by mouse on narrow terminals and esc-less hosts ([0acf522](https://github.com/tankdonut/torus/commit/0acf522db8e1e2301c012f29646eb55df6e853f5))

## [0.9.0](https://github.com/tankdonut/torus/compare/v0.8.0...v0.9.0) (2026-10-09)


### Features

* export TORUS_STATE_DIR and abbreviate state paths in output ([868f78b](https://github.com/tankdonut/torus/commit/868f78b94f0da916ad85b79e14b35afc5e28f874))


### Bug Fixes

* **deps:** update dependency pi-web-access to ^0.38.0 ([#32](https://github.com/tankdonut/torus/issues/32)) ([659730d](https://github.com/tankdonut/torus/commit/659730d01a2e4ffde67af16620cf1a4f653e81fe))
* **teams:** scope team state to the project namespace ([5f1ebfa](https://github.com/tankdonut/torus/commit/5f1ebfa32aa576991241ce6a28fd8b58bf5f7065))

## [0.8.0](https://github.com/tankdonut/torus/compare/v0.7.0...v0.8.0) (2026-10-09)


### Features

* **acp:** speak the Agent Client Protocol in both directions ([94472e9](https://github.com/tankdonut/torus/commit/94472e9d5bed7505935c331c6826488b25237ab3))
* doctor reports legacy state layout residue ([76a8649](https://github.com/tankdonut/torus/commit/76a86499e0135274182733cc5dde230a054771e1))
* **models:** user-configurable chains and alternate providers via chains.json ([e022cd3](https://github.com/tankdonut/torus/commit/e022cd311ef8d23b0968a3d11b7b2d4c5d95d357))
* project-scoped delegation logs and dream scoping ([5a79fd8](https://github.com/tankdonut/torus/commit/5a79fd8e6abc512a76ffbfb4536e8bfb45030a1f))
* project-scoped goal store with orphan-only GC ([e8be887](https://github.com/tankdonut/torus/commit/e8be887e1e91ae2a45a1b0a6f0edd14a2ff7b86a))
* project-scoped monitor logs ([b613225](https://github.com/tankdonut/torus/commit/b61322522fb575d2cea9c5f6585927814a54fc0f))
* project-scoped persona state with orphan-only GC ([9199f06](https://github.com/tankdonut/torus/commit/9199f063283bad1f7ad4a6ec1b45694a6199aea4))
* project-scoped plans and work ledgers ([003c728](https://github.com/tankdonut/torus/commit/003c728a1b4f48bd010d96e68c4a64d0b6209f96))
* project-scoped reflect state with orphan-only GC ([34c491d](https://github.com/tankdonut/torus/commit/34c491d445154cddaa3a42e56a9de4ad35415cbb))
* project-scoped todo store with orphan-only GC ([5e436a9](https://github.com/tankdonut/torus/commit/5e436a9bc68b5cef4e93e63254586b668a5e0e9f))
* sandbox host approvals stored per project ([8780f8a](https://github.com/tankdonut/torus/commit/8780f8a7bbaccb13eeaee91d0ce9ae58cb43f399))
* **skills:** expand torus-lsp-setup with full server table and config semantics ([8ff77f4](https://github.com/tankdonut/torus/commit/8ff77f4a820a2c7edb02e0f29db310249c9f7ea6))
* **state:** pi-style project key and per-project state dir helpers ([e998a75](https://github.com/tankdonut/torus/commit/e998a7583e8c4b11c0d1f88087e4b062b8cb7158))
* teams carry a project field with scoped defaults ([1b4d471](https://github.com/tankdonut/torus/commit/1b4d4712af9b93dd63617436a583b4d95dade16b))
* worktrees keyed by canonical project identity ([6caa7fe](https://github.com/tankdonut/torus/commit/6caa7fee864a5fbef2ab8b761fee419e3f716a65))


### Bug Fixes

* **deps:** force @modelcontextprotocol/sdk to 1.31.0 (Dependabot alert [#2](https://github.com/tankdonut/torus/issues/2)) ([ad489a2](https://github.com/tankdonut/torus/commit/ad489a2f7db9432f4071fc23f736a72418abb388))
* **payload:** pin payload installs to the baked repo lockfile ([e8f4bec](https://github.com/tankdonut/torus/commit/e8f4becd93db370d4196d6a99f2f06d0028aaba4))

## [0.7.0](https://github.com/tankdonut/torus/compare/v0.6.0...v0.7.0) (2026-10-09)


### Features

* **deps:** Update dependency @earendil-works/pi-ai to v1.1.0 ([ad478ac](https://github.com/tankdonut/torus/commit/ad478acbf80e77b903b6835e0b9eab2b46053ed6))
* **deps:** Update dependency @earendil-works/pi-coding-agent to v1.1.0 ([48bfbdb](https://github.com/tankdonut/torus/commit/48bfbdb8f076233c37e7802cd4515bc3174c6a90))
* **deps:** Update dependency @earendil-works/pi-tui to v1.1.0 ([246af60](https://github.com/tankdonut/torus/commit/246af60d04cfda078b912b4c5d9c3968d8ec3b37))
* rebuild overhead bench with robust stats, interleaving, and HTML report ([b7d6224](https://github.com/tankdonut/torus/commit/b7d622460276ee2fa3d1e6b61f0ef6c305dd02f4))


### Bug Fixes

* **deps:** raise node engines floor to 22.12 for sandbox-runtime 0.0.79 ([a6d7c5c](https://github.com/tankdonut/torus/commit/a6d7c5cab7bd92b84a9cb7185e524772e667a429))
* **deps:** update dependency @anthropic-ai/sandbox-runtime to v0.0.79 ([6d881d2](https://github.com/tankdonut/torus/commit/6d881d2549004fca19ae1c99d8425f6bcd90aa6d))
* **fleet:** show plain idle marker instead of banked work seconds ([9258133](https://github.com/tankdonut/torus/commit/92581334f715622d2e0f26377f75bfca44b57e27))
* **team:** normalize tasklist statuses so hand edits can't deadlock dependents ([903cbfc](https://github.com/tankdonut/torus/commit/903cbfcde143aba500ef60261569efdf97867217))
* **team:** resolve member model shorthands before records are written ([9352f5d](https://github.com/tankdonut/torus/commit/9352f5d027e57eb4ee32391b71885b1ba2ace7ea))

## [0.6.0](https://github.com/tankdonut/torus/compare/v0.5.0...v0.6.0) (2026-10-07)


### Features

* add scheduled triggers to torus serve ([6d419d9](https://github.com/tankdonut/torus/commit/6d419d9206678cb38a5e88921db19923e2462662))
* add torus serve with authenticated delegation API ([9e957aa](https://github.com/tankdonut/torus/commit/9e957aa171e05b5373976cab473da41136a6f8dd))
* add webhook triggers to torus serve ([8391c5a](https://github.com/tankdonut/torus/commit/8391c5ab513f06213cff19cec9886dc6f3062012))
* surface model errors from delegated runs ([2c04917](https://github.com/tankdonut/torus/commit/2c0491711c6d0daf1b95776b6e82b909526e1543))


### Bug Fixes

* restrict triggers-state file permissions ([7d4d711](https://github.com/tankdonut/torus/commit/7d4d7117322954e92c779e559706666b8c57a711))

## [0.5.0](https://github.com/tankdonut/torus/compare/v0.4.0...v0.5.0) (2026-10-07)


### Features

* add converge rows and the lens-review skill ([45b8118](https://github.com/tankdonut/torus/commit/45b8118cb271e001a66972214f5db7fa19745cdd))
* add opt-in member task self-claim ([12375bc](https://github.com/tankdonut/torus/commit/12375bcf36d0a6ec148f4d27c5580acb3dbde33b))
* block task claims on unmet dependencies ([9869b4d](https://github.com/tankdonut/torus/commit/9869b4d476b650c5726c5880533fb538273d63f6))
* emit structured results from core tools ([f2b7e33](https://github.com/tankdonut/torus/commit/f2b7e332749f72d430542496c934bb81966a6407))
* mirror work-ledger rows into session entries ([55f1635](https://github.com/tankdonut/torus/commit/55f1635e4054b8f33b71fdf6a244c82eb2d929a4))
* require plan approval before work binding ([ff347b4](https://github.com/tankdonut/torus/commit/ff347b4caee106e47c887ff59c59c615c3256f3a))
* surface stale in-progress team tasks ([f310cc2](https://github.com/tankdonut/torus/commit/f310cc236581b960df8eb56ec173a296100c4ef2))


### Bug Fixes

* refuse tasklist writes on missing teams instead of hanging ([82c9af0](https://github.com/tankdonut/torus/commit/82c9af0bc1fbdc5232f81d329ea7f9d10c0acf0f))

## [0.4.0](https://github.com/tankdonut/torus/compare/v0.3.0...v0.4.0) (2026-10-07)


### Features

* accept per-run model overrides in delegations ([a27652c](https://github.com/tankdonut/torus/commit/a27652cab8321220e4ef4ea78d69a8e5e4b7ffa8))
* add torus-vs-stock-pi overhead bench ([a3558ea](https://github.com/tankdonut/torus/commit/a3558ea323fa132c879adae2455c4266043a9dbd))
* colorize and click-route the fleet detail back chip ([98a8540](https://github.com/tankdonut/torus/commit/98a854044d965dfa5859d752fbd0bcdac16c460d))
* scope child agents with complete tool whitelists ([fef45a6](https://github.com/tankdonut/torus/commit/fef45a6e02b5d26fd15f9b909cd9be431cc2f786))
* scope MCP tools to researcher agents ([e8a465f](https://github.com/tankdonut/torus/commit/e8a465f30560dee1cba7f705f505700fd3f99d94))
* show engine-computed cost on delegation surfaces ([29ca42a](https://github.com/tankdonut/torus/commit/29ca42ad4ab18a940a2acbafc020bab6b1bfabec))
* show session cost in the statusline ([b602531](https://github.com/tankdonut/torus/commit/b6025310ab1b7cec1f90736d4734f8a76c0bb2b1))


### Bug Fixes

* alt+t fleet list scrolling, arrow keys, and run durations ([6761e96](https://github.com/tankdonut/torus/commit/6761e96df1c3102a04b94a0d122b3db3031ab30f))
* carry cost through live delegation snapshots ([7d316f2](https://github.com/tankdonut/torus/commit/7d316f2237013d1659d3bc8fa08a4b86144f145d))

## [0.3.0](https://github.com/tankdonut/torus/compare/v0.2.0...v0.3.0) (2026-10-07)


### Features

* enforce injection-defense clauses in agent prompts ([53526da](https://github.com/tankdonut/torus/commit/53526da4a46ce7e66f1ad64ab26ac4abf224e6d5))
* render research reports to themed standalone HTML ([1831834](https://github.com/tankdonut/torus/commit/1831834f46d63d80807bf37b01f3c549626563c5))
* style research reports as a print-ready dossier ([bad5583](https://github.com/tankdonut/torus/commit/bad5583fe33259a447b5f21254ee7bec5ba483bd))
* surface orphaned team tasks in team_status ([edb7211](https://github.com/tankdonut/torus/commit/edb7211463b5b177a32384bd5af3fbfec4d71577))


### Bug Fixes

* block symlinked paths in file guards ([da7af23](https://github.com/tankdonut/torus/commit/da7af23a8e5d09042afbb5fa2327e73c81928969))
* coalesce team wake-ups and quote the newest outbox tail ([f395c77](https://github.com/tankdonut/torus/commit/f395c770c12eeb0a715d295bed047fd7417d7f04))
* count every assistant turn in delegation tallies ([059a5c4](https://github.com/tankdonut/torus/commit/059a5c49956a1c3568ac3c958d2caec5f1544eda))
* flag custom tool failures with isError so refusals paint red ([bf2ac39](https://github.com/tankdonut/torus/commit/bf2ac39f758c172306357242ee08791b511144de))
* guard keywords.json against agent writes ([b63c8ca](https://github.com/tankdonut/torus/commit/b63c8cac9c56e8e761e09f01efda38f9171f0525))
* keep tables inside the report content column ([57570e2](https://github.com/tankdonut/torus/commit/57570e214f4cdbe1f956c9b11614ca4e68a5ef82))
* render edit success diffs in replayed fleet transcripts ([8a02ce4](https://github.com/tankdonut/torus/commit/8a02ce40f598c4b17b4097872b519e9c65c31849))
* show input tokens in fleet member lines ([8529b1c](https://github.com/tankdonut/torus/commit/8529b1c0beddab70283a051222e735d9091fae4c))
* widen report column to a fixed measure with larger body text ([532b459](https://github.com/tankdonut/torus/commit/532b459c38abf88018d8731d6642be1c86cd8949))
* widen report text measure and narrow the table breakout ([1315342](https://github.com/tankdonut/torus/commit/131534213fc1b7ab9e547d62c8e277a143e4ba81))

## [0.2.0](https://github.com/tankdonut/torus/compare/v0.1.0...v0.2.0) (2026-10-06)


### Features

* **deps:** Update dependency @earendil-works/pi-ai to v1.0.4 ([#9](https://github.com/tankdonut/torus/issues/9)) ([268baf9](https://github.com/tankdonut/torus/commit/268baf966abe13acc2239214e75173ebcc691864))
* **deps:** Update dependency @earendil-works/pi-coding-agent to v1.0.4 ([#10](https://github.com/tankdonut/torus/issues/10)) ([17857d3](https://github.com/tankdonut/torus/commit/17857d3384edb9de989678c306ed7c3ec64f68a7))
* **deps:** Update dependency @earendil-works/pi-tui to v1.0.4 ([#11](https://github.com/tankdonut/torus/issues/11)) ([8a8d16e](https://github.com/tankdonut/torus/commit/8a8d16efc75772e0f7951587b670e576be8aea7e))


### Bug Fixes

* **deps:** update dependency pi-web-access to ^0.37.0 ([#13](https://github.com/tankdonut/torus/issues/13)) ([71b18f9](https://github.com/tankdonut/torus/commit/71b18f96a7ca9b9e62492c82e96dd7921fdb9ce7))

## 0.1.0 (2026-10-05)


### Features

* add make.sh image/image-test targets sourcing .tool-versions pins ([8255cdb](https://github.com/tankdonut/torus/commit/8255cdbc0e554bc8923d1f8ba329a6d981ee809f))
* add multi-stage Dockerfile with pinned toolchain and full runtime deps ([e53312b](https://github.com/tankdonut/torus/commit/e53312bde9b117c7010a7fa89f3f2aec6dc3c1d3))
* add work extension for plan-execution state and deepen torus-plan/torus-execute skills ([6cbaa49](https://github.com/tankdonut/torus/commit/6cbaa4923a841a0ff4e1fc8657c68f4529693690))
* bake payload npm deps into the container image ([fe86a7e](https://github.com/tankdonut/torus/commit/fe86a7ea96eb6abaadf2284ab556cfb757791c72))
* dedupe dream/reflect entries against the store on apply ([6adf99f](https://github.com/tankdonut/torus/commit/6adf99f8579ab6e22fa426d212ad7bca7d0763b2))
* dual-trigger idle reflection — turn threshold, re-arm, per-session state ([4e9310c](https://github.com/tankdonut/torus/commit/4e9310c69a4de3865bb3bdf57bf2650e9ef3e306))
* feed the session transcript to idle reflection as primary activity ([f212085](https://github.com/tankdonut/torus/commit/f21208551ee9a0b53d7ceff857a6f8d5fa84e7ef))
* move fleet detail steer/stop into the footer status line ([1a9c9a4](https://github.com/tankdonut/torus/commit/1a9c9a4514ffeb8bd6763b60994d8c84af924a7c))
* per-session reflect-state layer (round-trip, GC, legacy unlink) ([b6d973e](https://github.com/tankdonut/torus/commit/b6d973ebe08d75b024b853b081c499628a00e6df))
* pin node/bun toolchain via .tool-versions and wire CI to it ([a94cc8a](https://github.com/tankdonut/torus/commit/a94cc8acfdf502264b37281839a7898e6ba96897))
* report torus version in /doctor ([4174abc](https://github.com/tankdonut/torus/commit/4174abc551cf4c4bf9f9c63b223da21269822745))
* stamp torus version into payload and launcher --version ([68698ef](https://github.com/tankdonut/torus/commit/68698ef7290510ef46e70ad7fcb1b21a007c0775))
* wake the model when a torus monitor fires and style its marker ([24b5e92](https://github.com/tankdonut/torus/commit/24b5e92702c27e1734590b01c083b27446a4a0c3))


### Bug Fixes

* delegate tool block — real turn counts, no start marker, click-to-fleet ([701a222](https://github.com/tankdonut/torus/commit/701a2222f00cba76df4fa1e130223ac2698c2d50))
* drop bwrap sandbox smoke — sandboxing unsupported in-container ([06ffcd0](https://github.com/tankdonut/torus/commit/06ffcd0dd52df56a8d8f982de16c12320424d58e))
* drop doubled blank-line separators in fleet transcript view ([51e77c3](https://github.com/tankdonut/torus/commit/51e77c335e3aac066d8ededf2f5715c631610c53))
* keep one blank row between fleet detail transcript and footer rule ([2d0e403](https://github.com/tankdonut/torus/commit/2d0e4033653a5245b4dcc252bb51e609642a5700))
* neutral start markers for background memory runs ([b4a284e](https://github.com/tankdonut/torus/commit/b4a284e6d267fb619e841df90965eb8ae37dbda8))
* quiet team wake-ups — skip "ready" handshakes, wake via triggerTurn marker ([c77778d](https://github.com/tankdonut/torus/commit/c77778d1d2d8bd3b63edeedf21a71bf4ce961112))
* resolve work slugs by prefix or substring, listing candidates in errors ([2b9acc7](https://github.com/tankdonut/torus/commit/2b9acc733b5eab4e60f4677e23c091824697b2a3))
* scope idle reflection to the invoking session's own delegation logs ([94fde71](https://github.com/tankdonut/torus/commit/94fde715d462b24b84f218ab8c52c6f5ba84ace7))
* send bare handle in fan-out result markers so the transcript line doesn't double the @ ([0f3d5d2](https://github.com/tankdonut/torus/commit/0f3d5d2e1c721bf69ad73d542052fcc1ea91b799))
* treat restricted-userns hosts as warned skip in bwrap smoke ([87f916d](https://github.com/tankdonut/torus/commit/87f916d741d331ba231d088183a8e623ec30981b))


### Miscellaneous Chores

* begin release cycle ([83c9b0d](https://github.com/tankdonut/torus/commit/83c9b0d5a8e985dbc26877b888dde313b437f55b))
* re-cut release 0.1.0 ([e1820a0](https://github.com/tankdonut/torus/commit/e1820a08a5e6140179f2251c6870760d453e8417))
