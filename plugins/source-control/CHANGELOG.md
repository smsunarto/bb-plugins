# Changelog

## [0.2.0](https://github.com/smsunarto/bb-plugins/compare/source-control/v0.1.0...source-control/v0.2.0) (2026-12-12)


### Features

* **gtd-sidebar,source-control:** Captain threads can't be settled or snoozed (BBP-80) ([#223](https://github.com/smsunarto/bb-plugins/issues/223)) ([1e2d8ac](https://github.com/smsunarto/bb-plugins/commit/1e2d8ac3f1fae3cdb4655771c4befc5736882b43))
* **mobile:** Wave 0 + Wave 1 mobile UI foundation and P0 fixes ([#343](https://github.com/smsunarto/bb-plugins/issues/343)) ([5a74f65](https://github.com/smsunarto/bb-plugins/commit/5a74f65659db37a4fe8d649262689d7cce8842cd))
* **plugins:** adopt bb 0.50 slot and refetch APIs ([#230](https://github.com/smsunarto/bb-plugins/issues/230)) ([51611a8](https://github.com/smsunarto/bb-plugins/commit/51611a81dda2c6dedd93e620df512832c44a35eb))
* **plugins:** run phone plugin pages under the home indicator ([#255](https://github.com/smsunarto/bb-plugins/issues/255)) ([a4418d6](https://github.com/smsunarto/bb-plugins/commit/a4418d6d3f05ea2bad8cf49eb47b5c41bdf7f077))
* **source-control,scott-tasks,genui:** PR pill and GenUI PR buttons open Review (BBP-36) ([#204](https://github.com/smsunarto/bb-plugins/issues/204)) ([31984ad](https://github.com/smsunarto/bb-plugins/commit/31984adcec40be393556a901a837368c6cb5b86a))
* **source-control:** add large-stack review categories, stepper, and overview ([3c75ead](https://github.com/smsunarto/bb-plugins/commit/3c75ead94de88cc34f285d81a3e68a4b9347c146))
* **source-control:** add lower-branch UI gating, cached PR chips, and review stack isolation ([39229a8](https://github.com/smsunarto/bb-plugins/commit/39229a86327b8b44825fea1dd2298fa79e7566ff))
* **source-control:** float the review bar as a compact centred pill ([#201](https://github.com/smsunarto/bb-plugins/issues/201)) ([499476a](https://github.com/smsunarto/bb-plugins/commit/499476afbc856fd23493e18619ba410cf4f9cc6a))
* **source-control:** infer stacked branches and write guards in linked worktrees ([e597e55](https://github.com/smsunarto/bb-plugins/commit/e597e55fba402524ac493af89606de9b5be7f290))
* **source-control:** keep a thread's pull request after its worktree is gone ([#192](https://github.com/smsunarto/bb-plugins/issues/192)) ([a3093f9](https://github.com/smsunarto/bb-plugins/commit/a3093f9fdaf62a9c551612a3bd1ecd761fd865b6))
* **source-control:** open GitHub PR links in Review ([#202](https://github.com/smsunarto/bb-plugins/issues/202)) ([efde357](https://github.com/smsunarto/bb-plugins/commit/efde35739a5361896f79cfa87ff0e1943eca2dd7))
* **source-control:** open Review in the thread's side panel ([#189](https://github.com/smsunarto/bb-plugins/issues/189)) ([ec06d9e](https://github.com/smsunarto/bb-plugins/commit/ec06d9e0575e666b5bd2c5e69c41fd4ebc189273))
* **source-control:** Open review on the local branch card and the Source Control tab (BBP-189) ([#304](https://github.com/smsunarto/bb-plugins/issues/304)) ([5e7cf94](https://github.com/smsunarto/bb-plugins/commit/5e7cf9432ccc6b3d2d4dcd3fde8df1d11dd0372a))
* **source-control:** optimistic merge with in-app notification ([#212](https://github.com/smsunarto/bb-plugins/issues/212)) ([79b90c5](https://github.com/smsunarto/bb-plugins/commit/79b90c57993707cd051c9e3c5b805e9221321353))
* **source-control:** render .patch/.diff files with the Review diff view ([#217](https://github.com/smsunarto/bb-plugins/issues/217)) ([69fb5db](https://github.com/smsunarto/bb-plugins/commit/69fb5dbec0ee747a22a63ddee6e818e079fc97b7))
* **ui:** publish the kit as the [@bb-plugins](https://github.com/bb-plugins) shadcn registry and migrate plugins to it ([#256](https://github.com/smsunarto/bb-plugins/issues/256)) ([6d3e671](https://github.com/smsunarto/bb-plugins/commit/6d3e671193b5aaea5406c22bdd1a8afb02249c2f))


### Bug Fixes

* bb 0.51 small plugin fixes (vimium undo, genui paging, agentation rail, source-control, kitchen-sink) ([#388](https://github.com/smsunarto/bb-plugins/issues/388)) ([3e6226d](https://github.com/smsunarto/bb-plugins/commit/3e6226d7752a9c7a4abc146e207bcfd49f4a7056))
* **gtd-sidebar,source-control:** treat only root captain-origin threads as long-lived (BBP-183) ([#298](https://github.com/smsunarto/bb-plugins/issues/298)) ([53fc392](https://github.com/smsunarto/bb-plugins/commit/53fc3926b61dd10f82959c4a99282704648d55c7))
* keep titles, labels and badges on one line on phones (BBP-285) ([#411](https://github.com/smsunarto/bb-plugins/issues/411)) ([34b2989](https://github.com/smsunarto/bb-plugins/commit/34b2989d8e421c2a0275b032ebc4fc38d29a93bb))
* **monokai:** panel tab switch without the expanding artifact ([#210](https://github.com/smsunarto/bb-plugins/issues/210)) ([dfb0139](https://github.com/smsunarto/bb-plugins/commit/dfb0139dbfb3dea21420d3dd22e590ca0d288365))
* **plugins:** stamp bb's plugin-scope attribute on self-labeled plugin UI ([#190](https://github.com/smsunarto/bb-plugins/issues/190)) ([60268f6](https://github.com/smsunarto/bb-plugins/commit/60268f6423114bcae8c8f488209fe6575c428ece))
* **prompt-banners:** one style source and a drift guard (BBP-135) ([#273](https://github.com/smsunarto/bb-plugins/issues/273)) ([367b40f](https://github.com/smsunarto/bb-plugins/commit/367b40f0d2f11b99ccdb138b18d3dca7865cd829))
* **review:** tighten source-control patch parser, add agentation server/ to files, narrow monokai diff-header observer, and update stale docs ([404bed7](https://github.com/smsunarto/bb-plugins/commit/404bed713b8ad07210e143808f07a2844be4b79f))
* **source-control,gtd-sidebar:** sidebar polish from UI feedback (BBP-130) ([#261](https://github.com/smsunarto/bb-plugins/issues/261)) ([371f964](https://github.com/smsunarto/bb-plugins/commit/371f964be43904466baa52c9bf70334d8d81dbc5))
* **source-control:** 44px phone targets on branch, commit, row and review controls; quieter confirm Cancel ([d0011fe](https://github.com/smsunarto/bb-plugins/commit/d0011fe482036b8bfd5f0ce8f57eb658eb8b0ebd))
* **source-control:** a write's fork answer is only its own; document the carry-over (BBP-232) ([#376](https://github.com/smsunarto/bb-plugins/issues/376)) ([21e1a4e](https://github.com/smsunarto/bb-plugins/commit/21e1a4e37e510c286d2c004279f248520e20581f))
* **source-control:** cards keep their height while loading, landed failures warn, notes speak to the reader ([02a41d1](https://github.com/smsunarto/bb-plugins/commit/02a41d14f478f8767c6eebc4b48e5127c601cb3b))
* **source-control:** drop the header icon script now that bb draws the action's icon ([#418](https://github.com/smsunarto/bb-plugins/issues/418)) ([d14d098](https://github.com/smsunarto/bb-plugins/commit/d14d098f6a66f6e9539eb653973d77a343ede115))
* **source-control:** format no-site problem message in backgroundRead ([7506305](https://github.com/smsunarto/bb-plugins/commit/7506305cfb4b070b9f2bdc67e7d2acf54b97632c))
* **source-control:** harden forge resilience, server lifecycle, and SQLite hygiene (pillar 2, BBP-116, BBP-118) ([c0d4a41](https://github.com/smsunarto/bb-plugins/commit/c0d4a41bd0a4399ae46c14f004bac5e4c3657e58))
* **source-control:** harden host and core speed and reliability ([06175fb](https://github.com/smsunarto/bb-plugins/commit/06175fbb6c473a02f8e1f3345ebf50e8d4a9f40b))
* **source-control:** harden thread surfaces, cards, actions, and mobile polish (pillars 3A & 5A, BBP-111) ([2f1521f](https://github.com/smsunarto/bb-plugins/commit/2f1521fc01a54c39854b90b050c73b67c1454232))
* **source-control:** one review per branch, bounded settle retries, thread-move fan-out (BBP-193) ([#330](https://github.com/smsunarto/bb-plugins/issues/330)) ([96c7ef4](https://github.com/smsunarto/bb-plugins/commit/96c7ef4b51f241be276f170388ec8ae4e0fa9b79))
* **source-control:** one status vocabulary on every surface, and a ship path that counts uncommitted files ([1bba950](https://github.com/smsunarto/bb-plugins/commit/1bba950e306539f36c067197fe523c4c969cc3a4))
* **source-control:** only settle a thread on Ship it after merge ([fd71a90](https://github.com/smsunarto/bb-plugins/commit/fd71a904ecd66632ec1742b33417f5f47640b84f))
* **source-control:** patch viewer follow-ups ([#235](https://github.com/smsunarto/bb-plugins/issues/235)) ([98a8649](https://github.com/smsunarto/bb-plugins/commit/98a86495f36f35d08558e11bc2c3f222795e16ac))
* **source-control:** publish and key a branch only under its own name (BBP-198) ([#329](https://github.com/smsunarto/bb-plugins/issues/329)) ([29a95c1](https://github.com/smsunarto/bb-plugins/commit/29a95c11d542bba3e192125866f6a093944afda8))
* **source-control:** push fork branches to the fork, without slowing git writes ([#355](https://github.com/smsunarto/bb-plugins/issues/355)) ([ef83637](https://github.com/smsunarto/bb-plugins/commit/ef83637f255c5b268ed10ab319452a160e9066e5))
* **source-control:** read a checkout once per arrival and keep guides from starting stale ([#360](https://github.com/smsunarto/bb-plugins/issues/360)) ([46d8262](https://github.com/smsunarto/bb-plugins/commit/46d82624a83383850f23d20f660cb5550f9a077a))
* **source-control:** refuse combined diffs in mail messages and new+rename headers ([e917a82](https://github.com/smsunarto/bb-plugins/commit/e917a82553ee621ee6ff1ee0588655b21b03c146))
* **source-control:** Retry ordering, per-checkout Retry, PR reads during lease renewal, touch-size Retry ([#374](https://github.com/smsunarto/bb-plugins/issues/374)) ([7ed5ad6](https://github.com/smsunarto/bb-plugins/commit/7ed5ad6a0f3d9fb8c6972c73f8415f4e297ea747))
* **source-control:** review page diff ergonomics, zero draft loss, AskPanel and mobile polish ([c67b6d3](https://github.com/smsunarto/bb-plugins/commit/c67b6d35657923a5304b1591edb821aaabfe96f7))
* **source-control:** show the Changes list once on a phone with the drawer open (BBP-288) ([#408](https://github.com/smsunarto/bb-plugins/issues/408)) ([33d5b9b](https://github.com/smsunarto/bb-plugins/commit/33d5b9be659724973e60a37251d44f2bced8ceba))
* **source-control:** stack bar on top, clearer guide status, host chip and tab alignment ([#446](https://github.com/smsunarto/bb-plugins/issues/446)) ([04bc630](https://github.com/smsunarto/bb-plugins/commit/04bc630619bd1552acd6b982dcaef3e5958e9b89))
* **ui:** keep useMediaQuery subscription stable per query ([#284](https://github.com/smsunarto/bb-plugins/issues/284)) ([0a8e140](https://github.com/smsunarto/bb-plugins/commit/0a8e140fb895697122ff76a320e04b739200365e))


### Performance Improvements

* **plugins:** fix live server hotspots, startup bundle/CSS bloat, and host reliability ([#281](https://github.com/smsunarto/bb-plugins/issues/281)) ([1b555ec](https://github.com/smsunarto/bb-plugins/commit/1b555ec3aba3dc8b271f3360d7ac14b45e8852c2))
* **source-control:** pillar 6 client perf, CSS diet, style hygiene, and DOM hack hardening ([6a4d681](https://github.com/smsunarto/bb-plugins/commit/6a4d6818dd2bddc5f2a9bb8e250cc97272d48a66))
