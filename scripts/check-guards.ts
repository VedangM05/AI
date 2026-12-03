// Offline self-check for the request guards (rate limiter, basic auth, retry-after parsing).
// Run: npx tsx scripts/check-guards.ts
import assert from "node:assert/strict";
import { rateLimit, basicAuthOk, retryAfterSeconds } from "../src/lib/guard";

// rate limit: 3 allowed per window, 4th blocked, window reset allows again
for (let i = 0; i < 3; i++) assert.equal(rateLimit("k", 3, 1000, 0).ok, true);
const blocked = rateLimit("k", 3, 1000, 100);
assert.equal(blocked.ok, false);
assert.equal(blocked.retryAfterSec, 1);
assert.equal(rateLimit("k", 3, 1000, 1001).ok, true);
assert.equal(rateLimit("other", 3, 1000, 100).ok, true); // keys are independent

// basic auth: disabled without credentials configured; otherwise exact match only
assert.equal(basicAuthOk(null), true);
const good = "Basic " + Buffer.from("me:secret").toString("base64");
assert.equal(basicAuthOk(good, "me", "secret"), true);
assert.equal(basicAuthOk(null, "me", "secret"), false);
assert.equal(basicAuthOk("Basic " + Buffer.from("me:wrong!").toString("base64"), "me", "secret"), false);
assert.equal(basicAuthOk("Bearer x", "me", "secret"), false);

// provider retry hints
assert.equal(retryAfterSeconds("Please try again in 4m42.096s."), 283);
assert.equal(retryAfterSeconds("try again in 5.602s"), 6);
assert.equal(retryAfterSeconds("try again in 1h2m3s"), 3723);
assert.equal(retryAfterSeconds("no hint here"), undefined);
console.log("check-guards OK");
