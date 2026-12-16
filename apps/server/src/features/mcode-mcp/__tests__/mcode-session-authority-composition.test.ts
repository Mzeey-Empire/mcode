import * as NodeHTTP from "node:http";
import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { ManagedRuntime } from "effect";
import { expect, it, vi } from "vitest";
import { McodeMcpServer } from "../mcode-mcp-server.js";
import { McodeSessionAuthority, McodeSessionAuthorityEffects } from "../mcode-session-authority.js";
import { projectRootTestFixture } from "../../projects/composition/project-root-test-support.js";

it.each([true, false])("shares one authority between provider ports and MCP (runtime: %s)", async (withRuntime) => {
  const runtime = ManagedRuntime.make(McodeSessionAuthority.layer);
  const effectRunner = makeBoundaryRunner(runtime);
  let mcode: McodeMcpServer | undefined;
  const late = { mcodeServer: () => {
    if (!mcode) throw new Error("MCP server is not ready");
    return mcode;
  } };
  const base = await projectRootTestFixture({}, late);
  const { root } = withRuntime ? await projectRootTestFixture({
    resolveEffectServices: async () => ({
      settingsService: base.root.settingsService, memoryPressureService: base.root.memoryPressure,
      envService: base.root.environment, mcodeSessionAuthority: await effectRunner.run(McodeSessionAuthorityEffects),
    }),
  }, late) : base;
  const authority = root.authority;
  if (withRuntime) expect(authority).toBe(await effectRunner.run(McodeSessionAuthorityEffects));
  mcode = new McodeMcpServer({ authority, effectRunner: withRuntime ? effectRunner : undefined, toolkits: [], logger: { error: () => {} } });
  const providerPort = root.providerHost.mcode;
  const chunks: Buffer[] = [];
  const socket = new NodeNet.Socket();
  Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
  try {
    mcode.setPort(1);
    const attachment = await providerPort.attach({
      providerId: "claude", sessionId: "shared-session", threadId: "shared-thread", threadControl: true,
    });
    if (!attachment) throw new Error("Expected an MCP attachment");
    expect(authority.resolve(attachment.token)).toEqual({
      providerId: "claude", sessionId: "shared-session", threadId: "shared-thread", threadControl: true,
    });
    const request = new NodeHTTP.IncomingMessage(socket);
    request.complete = true;
    request.method = "POST";
    request.url = new URL(attachment.url).pathname;
    const headers = {
      host: "127.0.0.1:1", authorization: `Bearer ${attachment.token}`,
      "content-type": "application/json", accept: "application/json, text/event-stream",
    };
    request.headers = headers;
    request.rawHeaders = Object.entries(headers).flat();
    request.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    request.push(null);
    const response = new NodeHTTP.ServerResponse(request);
    vi.spyOn(response, "write").mockImplementation((chunk: unknown) => {
      if (typeof chunk === "string" || chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
      return true;
    });
    vi.spyOn(response, "end").mockImplementation((chunk: unknown) => {
      if (typeof chunk === "string" || chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
      response.emit("finish");
      return response;
    });
    const finished = NodeEvents.once(response, "finish");
    await mcode.handle(request, response);
    await finished;
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(Buffer.concat(chunks).toString("utf8"))).toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
  } finally {
    await mcode.close();
    socket.destroy();
    await runtime.dispose();
  }
});
