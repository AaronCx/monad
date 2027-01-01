/** monadd on a free port, whatever port it is told: the usual one is that of whoever runs the tests. */
export {};
process.env.MONAD_OLLAMA_PORT = "1";
if (process.argv[2] === "--by-itself") {
  await import("../../../daemon/src/start.ts"); // It starts monadd once more, which is given its port below.
}
const at = process.argv.indexOf("--port");
if (at !== -1) {
  process.argv.splice(at, 2);
}
process.argv.push("--port", "0", "--app-port", "0");
await import("../../../daemon/src/main.ts");
