import { experimental_sandboxTempDir } from "@get-bb/plugin-sdk/testing/vitest-global-setup";
import { afterAll } from "bun:test";

// Keep Git in this suite independent of the developer's global configuration.
afterAll(experimental_sandboxTempDir());
