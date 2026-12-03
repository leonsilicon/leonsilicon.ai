#!/usr/bin/env node
import { runMain } from "@-/com.npmjs.citty-universal";
import { createInboxCommand } from "#command";

await runMain(createInboxCommand());
