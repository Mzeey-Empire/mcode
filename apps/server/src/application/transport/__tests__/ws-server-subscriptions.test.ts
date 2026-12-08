import "reflect-metadata";
import * as NodeEvents from "node:events";
import { afterEach, expect, it } from "vitest";
import { WebSocket } from "ws";
import { runBoundary } from "@mcode/shared/effect";
import { createWsServer } from "../ws-server.js";
import {
  _resetForTest, broadcast, clientCount, subscribedThreadIds, subscribeClientToThread,
} from "../push.js";

afterEach(() => _resetForTest());

it("releases subscriptions during an admitted request and ignores its late subscribe", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let completed = false;
  let serverClient: WebSocket | undefined;
  const { httpServer, wss, stopAdmissionAndDrain } = createWsServer({
    authToken: "test-token",
    singleInstance: false,
    shutdown: () => undefined,
    agentWorkload: { count: () => 0 },
    effectRunner: { run: runBoundary },
    terminalService: { disconnectClient: () => undefined },
    resolveBrowserAutomationHostAuthorization: () => null,
    backgroundCommands: {
      list: async () => {
        started.resolve();
        await release.promise;
        if (!serverClient) throw new Error("Socket was not accepted");
        subscribeClientToThread(serverClient, "thread-late");
        completed = true;
        return [];
      },
    },
  } as never);
  const connection = NodeEvents.once(wss, "connection").then(([socket]) => { serverClient = socket; });
  const listening = NodeEvents.once(httpServer, "listening");
  httpServer.listen(0, "127.0.0.1");
  await listening;
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("Server did not bind");
  const client = new WebSocket(`ws://127.0.0.1:${address.port}?token=test-token`);
  const messages: unknown[] = [];
  client.on("message", (data) => messages.push(JSON.parse(data.toString())));
  try {
    await NodeEvents.once(client, "open");
    await connection;
    const response = NodeEvents.once(client, "message");
    client.send(JSON.stringify({ id: "subscribe", method: "push.subscribeThread", params: { threadId: "thread-1" } }));
    await response;
    expect([...subscribedThreadIds()]).toEqual(["thread-1"]);
    client.send(JSON.stringify({ id: "held", method: "backgroundCommand.list", params: { threadId: "thread-1" } }));
    await started.promise;
    if (!serverClient) throw new Error("Socket was not accepted");
    const disconnected = NodeEvents.once(serverClient, "close");
    client.close();
    await NodeEvents.once(client, "close");
    await disconnected;
    expect(clientCount()).toBe(0);
    expect([...subscribedThreadIds()]).toEqual([]);
    broadcast("turn.fileEffectsUpdated", {
      threadId: "thread-1", turnId: "turn-1",
      summary: { revision: 1, fileCount: 0, additions: 0, deletions: 0, effects: [] },
    });
    release.resolve();
    await stopAdmissionAndDrain();
    expect(completed).toBe(true);
    expect([...subscribedThreadIds()]).toEqual([]);
    expect(messages).toEqual([{ id: "subscribe" }]);
  } finally {
    release.resolve();
    client.terminate();
    await stopAdmissionAndDrain();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});
