# Changelog

## [0.2.0](https://github.com/smsunarto/bb-plugins/compare/source-control/v0.1.0...source-control/v0.2.0) (2026-12-25)


### Features

* **source-control:** add large-stack review categories, stepper, and overview ([3c75ead](https://github.com/smsunarto/bb-plugins/commit/3c75ead94de88cc34f285d81a3e68a4b9347c146))
* **source-control:** add lower-branch UI gating, cached PR chips, and review stack isolation ([39229a8](https://github.com/smsunarto/bb-plugins/commit/39229a86327b8b44825fea1dd2298fa79e7566ff))
* **source-control:** bb 0.52 machine icons, single-thread Landed card, always-listed tools (BBP-355) ([#460](https://github.com/smsunarto/bb-plugins/issues/460)) ([faa7c61](https://github.com/smsunarto/bb-plugins/commit/faa7c61e2dd7a4b18fabd92d55880548faa9f8f0))
* **source-control:** infer stacked branches and write guards in linked worktrees ([e597e55](https://github.com/smsunarto/bb-plugins/commit/e597e55fba402524ac493af89606de9b5be7f290))
* **source-control:** merge review queue, diff navigation and inline comment improvements ([baca026](https://github.com/smsunarto/bb-plugins/commit/baca026d92cc17590e47a0a7ec4171011a5cda60))
* **source-control:** offer Create PR and Ship to main on cards and the Steps strip ([#578](https://github.com/smsunarto/bb-plugins/issues/578)) ([aa35f35](https://github.com/smsunarto/bb-plugins/commit/aa35f3539d088eaf3536006e122da7c6fdc3636c))
* **source-control:** select several PRs and act on them at once (BBP-364) ([#458](https://github.com/smsunarto/bb-plugins/issues/458)) ([b75a2a6](https://github.com/smsunarto/bb-plugins/commit/b75a2a673ff495e39b1136c10550dad8c17c3273))
* **source-control:** show independent landing steps above the composer ([#575](https://github.com/smsunarto/bb-plugins/issues/575)) ([551a3b4](https://github.com/smsunarto/bb-plugins/commit/551a3b4ff9b99525f0e5f7b16b2439c4c1daa23b))
* **source-control:** streamline the change queue, diffs and review ([ef27036](https://github.com/smsunarto/bb-plugins/commit/ef270367377e58992c31fc4d1daacf21f7188ebd))


### Bug Fixes

* bb 0.51 small plugin fixes (vimium undo, genui paging, agentation rail, source-control, kitchen-sink) ([#388](https://github.com/smsunarto/bb-plugins/issues/388)) ([3e6226d](https://github.com/smsunarto/bb-plugins/commit/3e6226d7752a9c7a4abc146e207bcfd49f4a7056))
* keep titles, labels and badges on one line on phones (BBP-285) ([#411](https://github.com/smsunarto/bb-plugins/issues/411)) ([34b2989](https://github.com/smsunarto/bb-plugins/commit/34b2989d8e421c2a0275b032ebc4fc38d29a93bb))
* **plugins:** merge invariant fixes across plugins and shared packages ([b5682ba](https://github.com/smsunarto/bb-plugins/commit/b5682ba218d1e6e2c2ad0bed1f0077b1d743de40))
* **slopcop:** bind finishes to review owners and preserve lens and marker identity ([eb2bc1f](https://github.com/smsunarto/bb-plugins/commit/eb2bc1ff422092393e35db2f6afa0b42b7a5f688))
* **source-control:** a write's fork answer is only its own; document the carry-over (BBP-232) ([#376](https://github.com/smsunarto/bb-plugins/issues/376)) ([21e1a4e](https://github.com/smsunarto/bb-plugins/commit/21e1a4e37e510c286d2c004279f248520e20581f))
* **source-control:** consolidate composer strip states ([#566](https://github.com/smsunarto/bb-plugins/issues/566)) ([334f82e](https://github.com/smsunarto/bb-plugins/commit/334f82ea8aa2be7d52e8d5dad25ff38174c046ff))
* **source-control:** drop the header icon script now that bb draws the action's icon ([#418](https://github.com/smsunarto/bb-plugins/issues/418)) ([d14d098](https://github.com/smsunarto/bb-plugins/commit/d14d098f6a66f6e9539eb653973d77a343ede115))
* **source-control:** format no-site problem message in backgroundRead ([7506305](https://github.com/smsunarto/bb-plugins/commit/7506305cfb4b070b9f2bdc67e7d2acf54b97632c))
* **source-control:** guard late read joins, confirm watch leases and retain observed patches ([dc8b9c4](https://github.com/smsunarto/bb-plugins/commit/dc8b9c4db66124e56e8a4a722a5382b5334449a1))
* **source-control:** harden forge resilience, server lifecycle, and SQLite hygiene (pillar 2, BBP-116, BBP-118) ([c0d4a41](https://github.com/smsunarto/bb-plugins/commit/c0d4a41bd0a4399ae46c14f004bac5e4c3657e58))
* **source-control:** harden host and core speed and reliability ([06175fb](https://github.com/smsunarto/bb-plugins/commit/06175fbb6c473a02f8e1f3345ebf50e8d4a9f40b))
* **source-control:** harden thread surfaces, cards, actions, and mobile polish (pillars 3A & 5A, BBP-111) ([2f1521f](https://github.com/smsunarto/bb-plugins/commit/2f1521fc01a54c39854b90b050c73b67c1454232))
* **source-control:** isolate selected commits and guard reviewed file revisions ([88d4d0d](https://github.com/smsunarto/bb-plugins/commit/88d4d0d7e34ebe61ca81e1b9ed131619a6070a65))
* **source-control:** keep a staged removal separate from its untracked working copy ([9e31b5c](https://github.com/smsunarto/bb-plugins/commit/9e31b5ceafbfe41a1df7574485bbc0f9fdcfdbad))
* **source-control:** keep filters and Select still as accounts load ([#473](https://github.com/smsunarto/bb-plugins/issues/473)) ([c28510c](https://github.com/smsunarto/bb-plugins/commit/c28510c3fb6529208ff8ec56b2fd1292b04e2a8c))
* **source-control:** keep mixed indentation in Landed examples inside code ([350fba3](https://github.com/smsunarto/bb-plugins/commit/350fba31094555801f134fcb11d0d5572f90d9b4))
* **source-control:** keep narrow tab actions aligned and show PR status once ([#576](https://github.com/smsunarto/bb-plugins/issues/576)) ([dabff57](https://github.com/smsunarto/bb-plugins/commit/dabff57a61ce1ff113f9d12f34fad000bc4c78d8))
* **source-control:** keep the composer strip's row through a thread switch ([#599](https://github.com/smsunarto/bb-plugins/issues/599)) ([69318ec](https://github.com/smsunarto/bb-plugins/commit/69318ec59171f45482de6716730b044ecc01dc7e))
* **source-control:** line Ship it up beside Merge in the composer strip (BBP-379) ([#466](https://github.com/smsunarto/bb-plugins/issues/466)) ([98bfbc4](https://github.com/smsunarto/bb-plugins/commit/98bfbc4b3c873f3e603dcba2470f46ac0aa7910f))
* **source-control:** make sticky file headers opaque (BBP-393) ([#476](https://github.com/smsunarto/bb-plugins/issues/476)) ([f6cef3a](https://github.com/smsunarto/bb-plugins/commit/f6cef3a2a21ad31590d586e544733dcd5713f9c2))
* **source-control:** preserve Git time checks when copying an index ([7de3cb3](https://github.com/smsunarto/bb-plugins/commit/7de3cb3ef4ff48159bfef49380b2a50dab0289be))
* **source-control:** publish hook edits and keep directory replacements outside literal selections ([08caffd](https://github.com/smsunarto/bb-plugins/commit/08caffdd51f064bb726dc05acb9d80ea64602cda))
* **source-control:** read a checkout once per arrival and keep guides from starting stale ([#360](https://github.com/smsunarto/bb-plugins/issues/360)) ([46d8262](https://github.com/smsunarto/bb-plugins/commit/46d82624a83383850f23d20f660cb5550f9a077a))
* **source-control:** report clipboard failures for PR links and snapshots ([a9ca376](https://github.com/smsunarto/bb-plugins/commit/a9ca376e8a10c8886e87edbce98c90731524bf59))
* **source-control:** resolve review and landed identities before reporting forge outcomes ([fe68718](https://github.com/smsunarto/bb-plugins/commit/fe6871826d853e2f8f34791e21d2565cd08f18f1))
* **source-control:** Retry ordering, per-checkout Retry, PR reads during lease renewal, touch-size Retry ([#374](https://github.com/smsunarto/bb-plugins/issues/374)) ([7ed5ad6](https://github.com/smsunarto/bb-plugins/commit/7ed5ad6a0f3d9fb8c6972c73f8415f4e297ea747))
* **source-control:** review page diff ergonomics, zero draft loss, AskPanel and mobile polish ([c67b6d3](https://github.com/smsunarto/bb-plugins/commit/c67b6d35657923a5304b1591edb821aaabfe96f7))
* **source-control:** show one PR link beside the composer Steps ([#587](https://github.com/smsunarto/bb-plugins/issues/587)) ([ea7be58](https://github.com/smsunarto/bb-plugins/commit/ea7be58f24731d2217beadca60beed560590fb32))
* **source-control:** show staged-only edits consistently and cap checkout file responses ([815d681](https://github.com/smsunarto/bb-plugins/commit/815d681e6bd2afdc0c585786d695e4b49f6bdd01))
* **source-control:** show the Changes list once on a phone with the drawer open (BBP-288) ([#408](https://github.com/smsunarto/bb-plugins/issues/408)) ([33d5b9b](https://github.com/smsunarto/bb-plugins/commit/33d5b9be659724973e60a37251d44f2bced8ceba))
* **source-control:** stack bar on top, clearer guide status, host chip and tab alignment ([#446](https://github.com/smsunarto/bb-plugins/issues/446)) ([04bc630](https://github.com/smsunarto/bb-plugins/commit/04bc630619bd1552acd6b982dcaef3e5958e9b89))
* **source-control:** stretch Steps connectors across the composer strip ([#585](https://github.com/smsunarto/bb-plugins/issues/585)) ([59caf15](https://github.com/smsunarto/bb-plugins/commit/59caf15a784c8a561d3bd8df310fa43c28d718a8))
* **ui:** stabilize mobile layouts and touch controls across plugins ([#540](https://github.com/smsunarto/bb-plugins/issues/540)) ([3fea717](https://github.com/smsunarto/bb-plugins/commit/3fea717b73e17c714226c1fdae15ffd912a26c0e))


### Performance Improvements

* **source-control:** bound snapshot encoding and classify review files once ([d8f4f60](https://github.com/smsunarto/bb-plugins/commit/d8f4f60153d08d4730ba94b1bc91a2304e4f52cc))
* **source-control:** pillar 6 client perf, CSS diet, style hygiene, and DOM hack hardening ([6a4d681](https://github.com/smsunarto/bb-plugins/commit/6a4d6818dd2bddc5f2a9bb8e250cc97272d48a66))
