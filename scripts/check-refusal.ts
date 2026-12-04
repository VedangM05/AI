// Live check of false-refusal detection (needs GOOGLE_API_KEY or GROQ_API_KEY).
// Run: npx tsx --env-file=.env.local scripts/check-refusal.ts
import assert from "node:assert/strict";
import { verifyAnswer } from "../src/lib/rag/verify";

const chunk = (text: string) => ({ id: "x", score: 0.8, payload: { source: "a.pdf", type: "text", text } }) as never;
const q = "What is the secret launch code for Project Ponytail?";
const has = [chunk("Project Ponytail briefing. The secret launch code for Project Ponytail is ORCA-4242.")];
const lacks = [chunk("Project Ponytail briefing. The project is led by the platform team and ships quarterly.")];

async function main() {
const flagged = await verifyAnswer("I don't know.", has, undefined, q);
assert.equal(flagged.falseRefusal, true, "refusal despite the answer in evidence must be flagged");
const honest = await verifyAnswer("I don't know.", lacks, undefined, q);
assert.ok(!honest.falseRefusal, "refusal when evidence lacks the answer must stand");
const noQuestion = await verifyAnswer("I don't know.", has);
assert.ok(!noQuestion.falseRefusal, "no question given: behaves as before");
console.log("check-refusal OK");
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
