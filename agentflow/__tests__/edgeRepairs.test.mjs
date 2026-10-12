import { test } from "vitest";
import { edgeCases } from "../../scripts/diag_agentflow_handoff_edges.mjs";

for (const { name, operation } of edgeCases) test(name, operation);
