// wasm-lock-cli.ts is the command line for wasm-lock.ts. It is a file of its
// own so that running it always runs the check, while tests import the module
// without side effects.

import { main } from "./wasm-lock.ts";

process.exitCode = main(process.argv.slice(2));
