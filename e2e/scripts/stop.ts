import { rm } from "node:fs/promises";
import { compose, generatedDirectory } from "./compose.ts";

compose(["down", "--volumes", "--remove-orphans"]);
await rm(generatedDirectory, { recursive: true, force: true });
