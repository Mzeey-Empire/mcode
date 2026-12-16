import "reflect-metadata";
import * as NodeFS from "node:fs";
import * as NodeHTTP from "node:http";
import * as NodePath from "node:path";
import type { Database } from "bun:sqlite";
import type { ProviderHostPorts } from "@mcode/providers";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { container } from "tsyringe";
import { expect, it } from "vitest";
import { EnvironmentLive, MemoryPressureLive, setupContainer } from "../../../application/composition/container.js";
import { WorkerOwnedTurnRuntime } from "../../agents/execution/worker-owned-turn-runtime.js";
import { SettingsEffects, SettingsLive } from "../../settings/settings-service.js";
import { EnvironmentEffects } from "../../../runtime/environment/env-service.js";
import { MemoryPressureEffects } from "../../../runtime/memory/memory-pressure-service.js";
import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { McodeMcpServer } from "../mcode-mcp-server.js";
import { McodeSessionAuthority, McodeSessionAuthorityEffects } from "../mcode-session-authority.js";

async function closeContainerServices(runtime: Pick<ManagedRuntime.ManagedRuntime<never, never>, "dispose">): Promise<void> {
  if (container.isRegistered(WorkerOwnedTurnRuntime)) await container.resolve(WorkerOwnedTurnRuntime).close();
  await runtime.dispose();
  if (container.isRegistered(ApplicationDatabaseWriter)) await container.resolve(ApplicationDatabaseWriter).close();
  if (container.isRegistered("Database")) container.resolve<Database>("Database").close(true);
  container.reset();
}

it.each([true, false])("shares one authority between provider ports and MCP (runtime: %s)", async (withRuntime) => {
  NodeFS.mkdirSync(".dev", { recursive: true });
  const directory = NodeFS.mkdtempSync(NodePath.resolve(".dev/mcode-mcp-authority-"));
  const previousDatabase = process.env.MCODE_DB_PATH;
  process.env.MCODE_DB_PATH = NodePath.join(directory, "mcode.db");
  container.reset();
  const services = Layer.mergeAll(SettingsLive, McodeSessionAuthority.layer);
  const runtime = ManagedRuntime.make(Layer.mergeAll(services, MemoryPressureLive.pipe(Layer.provide(services)), EnvironmentLive.pipe(Layer.provide(services))));
  const effectRunner = makeBoundaryRunner(runtime);
  let server: NodeHTTP.Server | undefined;
  let mcode: McodeMcpServer | undefined;
  try {
    await setupContainer(directory, {
      authToken: "terminal-test-token", singleInstance: false, instanceToken: null, worktreeIdentity: null,
      hostname: "127.0.0.1", port: 0,
    }, withRuntime ? {
      effectRunner,
      resolveEffectServices: () => effectRunner.run(Effect.all({
        settingsService: SettingsEffects,
        memoryPressureService: MemoryPressureEffects,
        envService: EnvironmentEffects,
        mcodeSessionAuthority: McodeSessionAuthorityEffects,
      })),
    } : {});
    const authority = container.resolve(McodeSessionAuthority);
    if (withRuntime) expect(authority).toBe(await effectRunner.run(McodeSessionAuthorityEffects));
    mcode = new McodeMcpServer({ authority, effectRunner: withRuntime ? effectRunner : undefined, toolkits: [], logger: { error: () => {} } });
    container.registerInstance(McodeMcpServer, mcode);
    const endpoint = mcode;
    server = NodeHTTP.createServer((req, res) => { void endpoint.handle(req, res); });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    mcode.setPort(address.port);
    const attachment = await container.resolve<ProviderHostPorts>("ProviderHostPorts").mcode.attach({
      providerId: "claude", sessionId: "shared-session", threadId: "shared-thread", threadControl: true,
    });
    if (!attachment) throw new Error("Expected an MCP attachment");
    expect(authority.resolve(attachment.token)).toEqual({
      providerId: "claude", sessionId: "shared-session", threadId: "shared-thread", threadControl: true,
    });
    const response = await fetch(attachment.url, {
      method: "POST",
      headers: { authorization: `Bearer ${attachment.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
  } finally {
    await mcode?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    }
    await closeContainerServices(runtime);
    if (previousDatabase === undefined) delete process.env.MCODE_DB_PATH;
    else process.env.MCODE_DB_PATH = previousDatabase;
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
