import { expect, it } from "vitest";
import { serverLogTail } from "../server-log-tail.js";

it("drops terminal colour codes so the failure details read as plain text", () => {
  expect(serverLogTail("\u001B[32minfo\u001B[39m: started\n\u001B[31merror\u001B[39m: failed\n")).toBe("info: started\nerror: failed");
});

it("keeps only the last 40 lines", () => {
  const lines = Array.from({ length: 50 }, (_, index) => `line ${index}`);
  const tail = serverLogTail(lines.join("\n")).split("\n");
  expect(tail).toHaveLength(40);
  expect(tail[0]).toBe("line 10");
  expect(tail.at(-1)).toBe("line 49");
});
