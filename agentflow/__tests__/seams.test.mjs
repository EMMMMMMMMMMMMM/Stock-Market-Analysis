import { test } from "vitest";
import { seamCases } from "../../scripts/diag_agentflow_seams.mjs";

for (const { name, operation } of seamCases) test(name, operation, 20000);
