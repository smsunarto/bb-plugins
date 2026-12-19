# Changelog

## [0.2.0](https://github.com/smsunarto/bb-plugins/compare/source-control/v0.1.0...source-control/v0.2.0) (2026-12-19)


### Features

* **mobile:** Wave 0 + Wave 1 mobile UI foundation and P0 fixes ([#343](https://github.com/smsunarto/bb-plugins/issues/343)) ([5a74f65](https://github.com/smsunarto/bb-plugins/commit/5a74f65659db37a4fe8d649262689d7cce8842cd))
* **source-control:** add large-stack review categories, stepper, and overview ([3c75ead](https://github.com/smsunarto/bb-plugins/commit/3c75ead94de88cc34f285d81a3e68a4b9347c146))
* **source-control:** add lower-branch UI gating, cached PR chips, and review stack isolation ([39229a8](https://github.com/smsunarto/bb-plugins/commit/39229a86327b8b44825fea1dd2298fa79e7566ff))
* **source-control:** bb 0.52 machine icons, single-thread Landed card, always-listed tools (BBP-355) ([#460](https://github.com/smsunarto/bb-plugins/issues/460)) ([faa7c61](https://github.com/smsunarto/bb-plugins/commit/faa7c61e2dd7a4b18fabd92d55880548faa9f8f0))
* **source-control:** infer stacked branches and write guards in linked worktrees ([e597e55](https://github.com/smsunarto/bb-plugins/commit/e597e55fba402524ac493af89606de9b5be7f290))
* **source-control:** select several PRs and act on them at once (BBP-364) ([#458](https://github.com/smsunarto/bb-plugins/issues/458)) ([b75a2a6](https://github.com/smsunarto/bb-plugins/commit/b75a2a673ff495e39b1136c10550dad8c17c3273))


### Bug Fixes

* bb 0.51 small plugin fixes (vimium undo, genui paging, agentation rail, source-control, kitchen-sink) ([#388](https://github.com/smsunarto/bb-plugins/issues/388)) ([3e6226d](https://github.com/smsunarto/bb-plugins/commit/3e6226d7752a9c7a4abc146e207bcfd49f4a7056))
* keep titles, labels and badges on one line on phones (BBP-285) ([#411](https://github.com/smsunarto/bb-plugins/issues/411)) ([34b2989](https://github.com/smsunarto/bb-plugins/commit/34b2989d8e421c2a0275b032ebc4fc38d29a93bb))
* **review:** tighten source-control patch parser, add agentation server/ to files, narrow monokai diff-header observer, and update stale docs ([404bed7](https://github.com/smsunarto/bb-plugins/commit/404bed713b8ad07210e143808f07a2844be4b79f))
* **source-control:** 44px phone targets on branch, commit, row and review controls; quieter confirm Cancel ([d0011fe](https://github.com/smsunarto/bb-plugins/commit/d0011fe482036b8bfd5f0ce8f57eb658eb8b0ebd))
* **source-control:** a write's fork answer is only its own; document the carry-over (BBP-232) ([#376](https://github.com/smsunarto/bb-plugins/issues/376)) ([21e1a4e](https://github.com/smsunarto/bb-plugins/commit/21e1a4e37e510c286d2c004279f248520e20581f))
* **source-control:** cards keep their height while loading, landed failures warn, notes speak to the reader ([02a41d1](https://github.com/smsunarto/bb-plugins/commit/02a41d14f478f8767c6eebc4b48e5127c601cb3b))
* **source-control:** drop the header icon script now that bb draws the action's icon ([#418](https://github.com/smsunarto/bb-plugins/issues/418)) ([d14d098](https://github.com/smsunarto/bb-plugins/commit/d14d098f6a66f6e9539eb653973d77a343ede115))
* **source-control:** format no-site problem message in backgroundRead ([7506305](https://github.com/smsunarto/bb-plugins/commit/7506305cfb4b070b9f2bdc67e7d2acf54b97632c))
* **source-control:** harden forge resilience, server lifecycle, and SQLite hygiene (pillar 2, BBP-116, BBP-118) ([c0d4a41](https://github.com/smsunarto/bb-plugins/commit/c0d4a41bd0a4399ae46c14f004bac5e4c3657e58))
* **source-control:** harden host and core speed and reliability ([06175fb](https://github.com/smsunarto/bb-plugins/commit/06175fbb6c473a02f8e1f3345ebf50e8d4a9f40b))
* **source-control:** harden thread surfaces, cards, actions, and mobile polish (pillars 3A & 5A, BBP-111) ([2f1521f](https://github.com/smsunarto/bb-plugins/commit/2f1521fc01a54c39854b90b050c73b67c1454232))
* **source-control:** keep filters and Select still as accounts load ([#473](https://github.com/smsunarto/bb-plugins/issues/473)) ([c28510c](https://github.com/smsunarto/bb-plugins/commit/c28510c3fb6529208ff8ec56b2fd1292b04e2a8c))
* **source-control:** line Ship it up beside Merge in the composer strip (BBP-379) ([#466](https://github.com/smsunarto/bb-plugins/issues/466)) ([98bfbc4](https://github.com/smsunarto/bb-plugins/commit/98bfbc4b3c873f3e603dcba2470f46ac0aa7910f))
* **source-control:** make sticky file headers opaque (BBP-393) ([#476](https://github.com/smsunarto/bb-plugins/issues/476)) ([f6cef3a](https://github.com/smsunarto/bb-plugins/commit/f6cef3a2a21ad31590d586e544733dcd5713f9c2))
* **source-control:** one review per branch, bounded settle retries, thread-move fan-out (BBP-193) ([#330](https://github.com/smsunarto/bb-plugins/issues/330)) ([96c7ef4](https://github.com/smsunarto/bb-plugins/commit/96c7ef4b51f241be276f170388ec8ae4e0fa9b79))
* **source-control:** one status vocabulary on every surface, and a ship path that counts uncommitted files ([1bba950](https://github.com/smsunarto/bb-plugins/commit/1bba950e306539f36c067197fe523c4c969cc3a4))
* **source-control:** publish and key a branch only under its own name (BBP-198) ([#329](https://github.com/smsunarto/bb-plugins/issues/329)) ([29a95c1](https://github.com/smsunarto/bb-plugins/commit/29a95c11d542bba3e192125866f6a093944afda8))
* **source-control:** push fork branches to the fork, without slowing git writes ([#355](https://github.com/smsunarto/bb-plugins/issues/355)) ([ef83637](https://github.com/smsunarto/bb-plugins/commit/ef83637f255c5b268ed10ab319452a160e9066e5))
* **source-control:** read a checkout once per arrival and keep guides from starting stale ([#360](https://github.com/smsunarto/bb-plugins/issues/360)) ([46d8262](https://github.com/smsunarto/bb-plugins/commit/46d82624a83383850f23d20f660cb5550f9a077a))
* **source-control:** refuse combined diffs in mail messages and new+rename headers ([e917a82](https://github.com/smsunarto/bb-plugins/commit/e917a82553ee621ee6ff1ee0588655b21b03c146))
* **source-control:** report clipboard failures for PR links and snapshots ([a9ca376](https://github.com/smsunarto/bb-plugins/commit/a9ca376e8a10c8886e87edbce98c90731524bf59))
* **source-control:** Retry ordering, per-checkout Retry, PR reads during lease renewal, touch-size Retry ([#374](https://github.com/smsunarto/bb-plugins/issues/374)) ([7ed5ad6](https://github.com/smsunarto/bb-plugins/commit/7ed5ad6a0f3d9fb8c6972c73f8415f4e297ea747))
* **source-control:** review page diff ergonomics, zero draft loss, AskPanel and mobile polish ([c67b6d3](https://github.com/smsunarto/bb-plugins/commit/c67b6d35657923a5304b1591edb821aaabfe96f7))
* **source-control:** show the Changes list once on a phone with the drawer open (BBP-288) ([#408](https://github.com/smsunarto/bb-plugins/issues/408)) ([33d5b9b](https://github.com/smsunarto/bb-plugins/commit/33d5b9be659724973e60a37251d44f2bced8ceba))
* **source-control:** stack bar on top, clearer guide status, host chip and tab alignment ([#446](https://github.com/smsunarto/bb-plugins/issues/446)) ([04bc630](https://github.com/smsunarto/bb-plugins/commit/04bc630619bd1552acd6b982dcaef3e5958e9b89))
* **ui:** stabilize mobile layouts and touch controls across plugins ([#540](https://github.com/smsunarto/bb-plugins/issues/540)) ([3fea717](https://github.com/smsunarto/bb-plugins/commit/3fea717b73e17c714226c1fdae15ffd912a26c0e))


### Performance Improvements

* **source-control:** bound snapshot encoding and classify review files once ([d8f4f60](https://github.com/smsunarto/bb-plugins/commit/d8f4f60153d08d4730ba94b1bc91a2304e4f52cc))
* **source-control:** pillar 6 client perf, CSS diet, style hygiene, and DOM hack hardening ([6a4d681](https://github.com/smsunarto/bb-plugins/commit/6a4d6818dd2bddc5f2a9bb8e250cc97272d48a66))
