// `bun test` preloads this from each bunfig.toml. Tests run through Vite+, which
// sets the memory limit, the temp folder and the setup files that bun would skip.
console.error("Use `vp test run <file>` here. `bun test` skips this repository's memory limit.");
process.exit(1);
