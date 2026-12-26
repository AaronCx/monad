/** monadd on a free port, whatever port it is told: the usual one is that of whoever runs the tests. */
const at = process.argv.indexOf("--port");
if (at !== -1) {
  process.argv.splice(at, 2);
}
process.argv.push("--port", "0", "--app-port", "0");
process.env.MONAD_OLLAMA_PORT = "1";
await import("../../../daemon/src/main.ts");
export {};
