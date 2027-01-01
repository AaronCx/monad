import { holdAwake } from "../../src/awake-hold.ts";

/** A process that keeps the computer awake as monadd does, says "held" or why it cannot, and then lives until it is killed. */
const hold = await holdAwake();
console.log(typeof hold === "string" ? hold : "held");
setInterval(() => {}, 1_000);
