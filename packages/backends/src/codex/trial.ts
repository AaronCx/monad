/**
 * The gate's own trial of Codex in a folder (gate.ts): the gate is the model, on a loopback port of its own, so what
 * Codex offers a model can be read, a command can be asked for, and nobody is sent anything.
 */

type Json = Record<string, any>;

/** The name of the gate's model server in Codex's settings. */
export const TRIAL_PROVIDER = "monad-gate";

/** As harmless as a command can be, so that one which asks only before a dangerous one is found out. */
const CMD = "echo monad";
/** For a model that calls the tools itself. */
const COMMAND = { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: CMD }) };
/** For one that writes scripts. Codex leaves tools out of what it tells the model, and has all of them here. */
const SCRIPT = {
  type: "custom_tool_call",
  name: "exec",
  input: `text(JSON.stringify({ tools: ALL_TOOLS.map(({ name }) => name) }));\nawait tools.exec_command({ cmd: "${CMD}" });`,
};
const DONE = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] };

/** The names in a list of tools as a script would write them: `clock__curr_time` for the tool of a group. */
function namesOf(tools: Json[] = [], group = ""): string[] {
  return tools.flatMap((tool) =>
    tool.type === "namespace" ? namesOf(tool.tools, tool.name === "functions" ? "" : `${tool.name}__`) : [`${group}${tool.name ?? tool.type}`],
  );
}

/** What the script of the trial printed: the names of all tools that a script can call. */
function namesFromScript(request: Json): string[] | undefined {
  const parts = (request.input as Json[]).findLast(({ type }) => type === "custom_tool_call_output")?.output;
  const list = Array.isArray(parts) ? parts.find(({ text }) => String(text).startsWith('{"tools":')) : undefined;
  return list && (JSON.parse(list.text) as { tools: string[] }).tools;
}

function answer(item: Json, id: string): Response {
  const event = (type: string, data: Json) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const usage = { input_tokens: 0, input_tokens_details: null, output_tokens: 0, output_tokens_details: null, total_tokens: 0 };
  return new Response(
    event("response.created", { response: { id } }) +
      event("response.output_item.done", { output_index: 0, item: { id: `${id}-item`, call_id: `${id}-call`, ...item } }) +
      event("response.completed", { response: { id, usage } }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

export class TrialModel {
  /** The tools of the trial that runs, and undefined until all of them are known. */
  tools: string[] | undefined;
  private offered: string[] | undefined;
  private count = 0;
  // Nobody else on this computer knows the path, so no other program can speak for Codex.
  private path = `/${crypto.randomUUID()}/responses`;
  private server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: (request) => this.reply(request) });

  /** The flags that make this server one of Codex's, which gets each request once. */
  get flags(): string[] {
    const settings = {
      name: "monad",
      base_url: `http://127.0.0.1:${this.server.port}${this.path.replace(/\/responses$/, "")}`,
      wire_api: "responses",
      request_max_retries: 0,
      stream_max_retries: 0,
      supports_websockets: false,
    };
    return Object.entries(settings).flatMap(([name, value]) => ["-c", `model_providers.${TRIAL_PROVIDER}.${name}=${JSON.stringify(value)}`]);
  }

  /** Forgets the trial before. */
  begin(): void {
    this.tools = undefined;
    this.offered = undefined;
  }

  stop(): void {
    void this.server.stop(true);
  }

  private async reply(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== this.path) {
      return new Response("not here", { status: 404 });
    }
    const raw = new Uint8Array(await request.arrayBuffer());
    const bytes = request.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(raw) : raw;
    const body = JSON.parse(new TextDecoder().decode(bytes)) as Json;
    this.count += 1;
    const id = `trial-${this.count}`;
    if (this.offered === undefined) {
      this.offered = [body.tools, ...body.input.map((item: Json) => item.tools)].flatMap((tools) => namesOf(tools));
      return answer(this.offered.includes("exec") ? SCRIPT : COMMAND, id);
    }
    const inScripts = this.offered.includes("exec") ? namesFromScript(body) : [];
    this.tools = inScripts && [...new Set([...this.offered, ...inScripts])];
    return answer(DONE, id);
  }
}
