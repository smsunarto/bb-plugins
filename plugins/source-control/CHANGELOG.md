# Changelog

## [0.2.0](https://github.com/smsunarto/bb-plugins/compare/source-control/v0.1.0...source-control/v0.2.0) (2027-01-01)


### Features

* **source-control:** merge review queue, diff navigation and inline comment improvements ([baca026](https://github.com/smsunarto/bb-plugins/commit/baca026d92cc17590e47a0a7ec4171011a5cda60))
* **source-control:** offer Create PR and Ship to main on cards and the Steps strip ([#578](https://github.com/smsunarto/bb-plugins/issues/578)) ([aa35f35](https://github.com/smsunarto/bb-plugins/commit/aa35f3539d088eaf3536006e122da7c6fdc3636c))
* **source-control:** refresh in the background and simplify the review page (BBP-193) ([#633](https://github.com/smsunarto/bb-plugins/issues/633)) ([859e06e](https://github.com/smsunarto/bb-plugins/commit/859e06ec3efdcbc6abd839a090a7d799b1bd0dab))
* **source-control:** show independent landing steps above the composer ([#575](https://github.com/smsunarto/bb-plugins/issues/575)) ([551a3b4](https://github.com/smsunarto/bb-plugins/commit/551a3b4ff9b99525f0e5f7b16b2439c4c1daa23b))
* **source-control:** streamline the change queue, diffs and review ([ef27036](https://github.com/smsunarto/bb-plugins/commit/ef270367377e58992c31fc4d1daacf21f7188ebd))
* **source-control:** the finished card says Merged, in the merge colour ([#717](https://github.com/smsunarto/bb-plugins/issues/717)) ([9a4398a](https://github.com/smsunarto/bb-plugins/commit/9a4398a6fac13c1ac6143099146007d1dec55061))
* **source-control:** track PR ownership, choose worktree bases and evaluate Git behavior ([#719](https://github.com/smsunarto/bb-plugins/issues/719)) ([e5a1004](https://github.com/smsunarto/bb-plugins/commit/e5a1004935e00dc3b08296aa9ac448372a58cbd1))
* **tooling:** cache workspace checks and plugin builds with Moon ([f67895d](https://github.com/smsunarto/bb-plugins/commit/f67895dab113f8620c93de38689011de242528e0))
* **tooling:** merge Moon workspace caching for checks and builds ([20bb3b0](https://github.com/smsunarto/bb-plugins/commit/20bb3b0d6a759d93980588cd997d000e776e5080))
* **ui,dotfiles,source-control:** one sidebar for Dotfiles and the file tree too ([#692](https://github.com/smsunarto/bb-plugins/issues/692)) ([4f421d6](https://github.com/smsunarto/bb-plugins/commit/4f421d6c56355c20cdfa949a4ccbbbdf11441b3a))


### Bug Fixes

* bring the forked plugins up to date with their upstreams ([#694](https://github.com/smsunarto/bb-plugins/issues/694)) ([d8b5287](https://github.com/smsunarto/bb-plugins/commit/d8b5287d9ebb50eb8c5c095c8906d8690e6cb574))
* **gtd-sidebar,source-control,ui:** seven design problems found in Paper ([#688](https://github.com/smsunarto/bb-plugins/issues/688)) ([c53adb7](https://github.com/smsunarto/bb-plugins/commit/c53adb763aa2cb837d0e9193aa6bb4bda14a9fe7))
* **gtd-sidebar:** line the arrows up with the icons ([#707](https://github.com/smsunarto/bb-plugins/issues/707)) ([899dec3](https://github.com/smsunarto/bb-plugins/commit/899dec3ae2422817ae7eb0be5e772b3409689fab))
* **gtd-sidebar:** never settle a thread that still has open questions or work (BBP-177) ([#615](https://github.com/smsunarto/bb-plugins/issues/615)) ([dcc729f](https://github.com/smsunarto/bb-plugins/commit/dcc729f20242172f107e3efff4ad09a5b3437d6e))
* **plugins:** merge invariant fixes across plugins and shared packages ([b5682ba](https://github.com/smsunarto/bb-plugins/commit/b5682ba218d1e6e2c2ad0bed1f0077b1d743de40))
* **plugins:** shimmer until data loads instead of showing a guess (BBP-207) ([#640](https://github.com/smsunarto/bb-plugins/issues/640)) ([8d42371](https://github.com/smsunarto/bb-plugins/commit/8d42371bd1f4f8e7ad1df82ce8df715e418133d1))
* **slopcop:** bind finishes to review owners and preserve lens and marker identity ([eb2bc1f](https://github.com/smsunarto/bb-plugins/commit/eb2bc1ff422092393e35db2f6afa0b42b7a5f688))
* **source-control:** consolidate composer strip states ([#566](https://github.com/smsunarto/bb-plugins/issues/566)) ([334f82e](https://github.com/smsunarto/bb-plugins/commit/334f82ea8aa2be7d52e8d5dad25ff38174c046ff))
* **source-control:** guard late read joins, confirm watch leases and retain observed patches ([dc8b9c4](https://github.com/smsunarto/bb-plugins/commit/dc8b9c4db66124e56e8a4a722a5382b5334449a1))
* **source-control:** isolate selected commits and guard reviewed file revisions ([88d4d0d](https://github.com/smsunarto/bb-plugins/commit/88d4d0d7e34ebe61ca81e1b9ed131619a6070a65))
* **source-control:** keep a staged removal separate from its untracked working copy ([9e31b5c](https://github.com/smsunarto/bb-plugins/commit/9e31b5ceafbfe41a1df7574485bbc0f9fdcfdbad))
* **source-control:** keep filters and Select still as accounts load ([#473](https://github.com/smsunarto/bb-plugins/issues/473)) ([c28510c](https://github.com/smsunarto/bb-plugins/commit/c28510c3fb6529208ff8ec56b2fd1292b04e2a8c))
* **source-control:** keep mixed indentation in Landed examples inside code ([350fba3](https://github.com/smsunarto/bb-plugins/commit/350fba31094555801f134fcb11d0d5572f90d9b4))
* **source-control:** keep narrow tab actions aligned and show PR status once ([#576](https://github.com/smsunarto/bb-plugins/issues/576)) ([dabff57](https://github.com/smsunarto/bb-plugins/commit/dabff57a61ce1ff113f9d12f34fad000bc4c78d8))
* **source-control:** keep the composer strip's row through a thread switch ([#599](https://github.com/smsunarto/bb-plugins/issues/599)) ([69318ec](https://github.com/smsunarto/bb-plugins/commit/69318ec59171f45482de6716730b044ecc01dc7e))
* **source-control:** loading states in a thread's cards, tab, strip and Send ([#661](https://github.com/smsunarto/bb-plugins/issues/661)) ([5aa31db](https://github.com/smsunarto/bb-plugins/commit/5aa31db55dafc0f19d879839c6ca59e69372a43d))
* **source-control:** loading states on a change's review page ([#659](https://github.com/smsunarto/bb-plugins/issues/659)) ([78f953c](https://github.com/smsunarto/bb-plugins/commit/78f953cacf4a3a4d0076cba90898a680fa193464))
* **source-control:** loading states on the review page and page list (BBP-223) ([#650](https://github.com/smsunarto/bb-plugins/issues/650)) ([14fee0e](https://github.com/smsunarto/bb-plugins/commit/14fee0edfa7aa3300911e320fb6afbf33ff404af))
* **source-control:** make sticky file headers opaque (BBP-393) ([#476](https://github.com/smsunarto/bb-plugins/issues/476)) ([f6cef3a](https://github.com/smsunarto/bb-plugins/commit/f6cef3a2a21ad31590d586e544733dcd5713f9c2))
* **source-control:** preserve Git time checks when copying an index ([7de3cb3](https://github.com/smsunarto/bb-plugins/commit/7de3cb3ef4ff48159bfef49380b2a50dab0289be))
* **source-control:** publish hook edits and keep directory replacements outside literal selections ([08caffd](https://github.com/smsunarto/bb-plugins/commit/08caffdd51f064bb726dc05acb9d80ea64602cda))
* **source-control:** resolve review and landed identities before reporting forge outcomes ([fe68718](https://github.com/smsunarto/bb-plugins/commit/fe6871826d853e2f8f34791e21d2565cd08f18f1))
* **source-control:** show a shared folder's work only on the threads that did it (BBP-222) ([#656](https://github.com/smsunarto/bb-plugins/issues/656)) ([be6c0eb](https://github.com/smsunarto/bb-plugins/commit/be6c0eb71b7933a66667cf00b5845724ad8e1730))
* **source-control:** show nothing for a leftover GitButler branch (BBP-213) ([#643](https://github.com/smsunarto/bb-plugins/issues/643)) ([87087e5](https://github.com/smsunarto/bb-plugins/commit/87087e5dec9a927afae9f22ac481f5dcb3aab084))
* **source-control:** show one PR link beside the composer Steps ([#587](https://github.com/smsunarto/bb-plugins/issues/587)) ([ea7be58](https://github.com/smsunarto/bb-plugins/commit/ea7be58f24731d2217beadca60beed560590fb32))
* **source-control:** show staged-only edits consistently and cap checkout file responses ([815d681](https://github.com/smsunarto/bb-plugins/commit/815d681e6bd2afdc0c585786d695e4b49f6bdd01))
* **source-control:** stretch Steps connectors across the composer strip ([#585](https://github.com/smsunarto/bb-plugins/issues/585)) ([59caf15](https://github.com/smsunarto/bb-plugins/commit/59caf15a784c8a561d3bd8df310fa43c28d718a8))
* **ui:** stabilize mobile layouts and touch controls across plugins ([#540](https://github.com/smsunarto/bb-plugins/issues/540)) ([3fea717](https://github.com/smsunarto/bb-plugins/commit/3fea717b73e17c714226c1fdae15ffd912a26c0e))
