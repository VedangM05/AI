// Self-check for chunkText (src/lib/rag/ingest.ts). No API keys or services needed.
// Run: npx tsx scripts/check-chunker.ts
import assert from "node:assert";
import { chunkText } from "../src/lib/rag/ingest";

const short = "Para one.\n\nPara two.";
const s1 = chunkText(short, 1500);
assert.strictEqual(s1.length, 1, "small text should merge into one chunk");

const big = Array.from({ length: 5 }, (_, i) => `Paragraph ${i} content here. `.repeat(10)).join("\n\n");
const s2 = chunkText(big, 200);
assert.ok(s2.length > 1, "large text should split into multiple chunks");
assert.ok(s2.every((c) => c.length <= 210), "chunks should roughly respect maxChars");

const oneHugeParagraph = "Sentence one is here. ".repeat(30);
const s3 = chunkText(oneHugeParagraph, 300);
assert.ok(s3.length > 1, "an oversized single paragraph should split by sentence");
assert.ok(s3.every((c) => c.length <= 320), "sentence-split chunks should roughly respect maxChars");

const noPunctuation = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
const s4 = chunkText(noPunctuation, 300);
assert.ok(s4.length > 1 && s4.every((c) => c.length <= 300), "punctuation-free text must still respect maxChars");
assert.strictEqual(s4.join(" "), noPunctuation, "word-split must not lose or alter text");

console.log("chunkText self-check OK");
