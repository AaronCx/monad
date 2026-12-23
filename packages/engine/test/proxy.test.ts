import { describe, expect, test } from "bun:test";
import { refuseProxy } from "../src/proxy.ts";

describe("refuseProxy", () => {
  const proxy = "http://proxy.example:3128";
  const LOCAL = "http://127.0.0.1:9/v1";
  test.each([
    [LOCAL, { HTTP_PROXY: proxy }, "127.0.0.1"],
    [LOCAL, { http_proxy: proxy, NO_PROXY: "localhost,example.com" }, "127.0.0.1"],
    [LOCAL, { HTTP_PROXY: proxy, no_proxy: "", NO_PROXY: "127.0.0.1" }, "127.0.0.1"], // Bun reads the first only.
    [LOCAL, { HTTP_PROXY: proxy, NO_PROXY: "x.org,\u00a0127.0.0.1" }, "127.0.0.1"], // Pasted; Bun keeps it in the name.
    [LOCAL, { HTTP_PROXY: proxy, NO_PROXY: "\u2003*" }, "127.0.0.1"],
    [LOCAL, { HTTP_PROXY: proxy, NO_PROXY: "x.org,\t127.0.0.1 " }, undefined],
    [LOCAL, { http_proxy: "", HTTP_PROXY: proxy }, "127.0.0.1"], // Bun 1.3.14 goes on to the second.
    ["http://127.0.0.1:9", { HTTP_PROXY: proxy }, "127.0.0.1"], // As the CLI writes the address of monadd.
    ["http://localhost:9/v1", { HTTP_PROXY: proxy, NO_PROXY: "127.0.0.1" }, "localhost"],
    ["http://[::1]:9/v1", { HTTP_PROXY: proxy, NO_PROXY: "::1" }, "[::1]"],
    // Two more that lead to this machine. Measured: Bun gives them to the proxy unless NO_PROXY has them letter for letter.
    ["http://0.0.0.0:9/v1", { HTTP_PROXY: proxy, NO_PROXY: "127.0.0.1" }, "0.0.0.0"],
    ["http://[::]:9/v1", { HTTP_PROXY: proxy, NO_PROXY: "[::1],::" }, "[::]"],
    ["http://0.0.0.0:9/v1", { HTTP_PROXY: proxy, NO_PROXY: "0.0.0.0" }, undefined],
    ["http://[::]:9/v1", { HTTP_PROXY: proxy, NO_PROXY: "[::]" }, undefined],
    [LOCAL, { HTTP_PROXY: proxy, NO_PROXY: "example.com, 127.0.0.1" }, undefined],
    ["http://[::1]:9/v1", { HTTP_PROXY: proxy, NO_PROXY: "[::1]" }, undefined],
    [LOCAL, { HTTP_PROXY: proxy, NO_PROXY: "*" }, undefined],
    [LOCAL, { HTTPS_PROXY: proxy, HTTP_PROXY: "" }, undefined],
    ["https://127.0.0.1:9/v1", { HTTP_PROXY: proxy }, undefined],
    ["http://models.example/v1", { HTTP_PROXY: proxy }, undefined], // What a proxy is for; never with a key.
  ])("%s with %p: refused for %p", (url, variables, host) => {
    if (host === undefined) {
      expect(() => refuseProxy(url, variables)).not.toThrow();
    } else {
      const list = "no_proxy" in variables ? "no_proxy" : "NO_PROXY";
      expect(() => refuseProxy(url, variables)).toThrow(
        `HTTP_PROXY is set, so a proxy would get the requests to ${url}, keys included; add ${host} to ${list} in the environment monad starts from`,
      );
    }
  });
});
