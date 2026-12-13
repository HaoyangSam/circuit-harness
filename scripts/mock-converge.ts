import { readFileSync } from "node:fs";
import { generateConverged } from "../src/agent/index.js";

const base = JSON.parse(readFileSync("examples/stm32-min.json", "utf8"));
const bad = JSON.parse(JSON.stringify(base));
bad.components.find((c: { ref: string }) => c.ref === "R2").value = "10";
const good = JSON.parse(JSON.stringify(base));

let calls = 0;
(globalThis as unknown as { fetch: unknown }).fetch = async () => {
  calls++;
  const content = JSON.stringify(calls === 1 ? bad : good);
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};
process.env.CIRCUIT_API_KEY = "mock-key";
process.env.CIRCUIT_MODEL = "mock-model";

const r = await generateConverged("做个 STM32 最小系统，带 LED 和 SWD", {
  maxRounds: 3,
  onRound: (x) => {
    const errs = x.errors.filter((e) => e.severity === "error");
    console.log(`round ${x.round}: ${errs.length} error, repaired ${x.repaired}`);
    for (const e of errs) console.log(`   ${e.code} ${e.detail}`);
  },
});

console.log(`result: ok=${r.ok} rounds=${r.rounds} modelCalls=${calls}`);
