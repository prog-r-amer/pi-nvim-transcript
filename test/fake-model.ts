// A scripted model behind an OpenAI-compatible endpoint, so the tests need no network.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (content: any): string =>
  typeof content === "string" ? content : content.map((b: any) => b.text ?? "").join("");

// "tool" calls bash, "think" reasons first, "slow" streams for a few seconds, anything else is echoed.
export const fakeModel = async (t: TestContext) => {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const last = JSON.parse(body).messages.at(-1);
    const ask = text(last.content ?? "");
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish_reason: string | null = null) =>
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    let finish = "stop";
    if (last.role === "tool") send({ content: "Tool finished." });
    else if (ask === "tool") {
      const call = { name: "bash", arguments: JSON.stringify({ command: "echo from-the-tool" }) };
      send({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: call }] });
      finish = "tool_calls";
    } else if (ask === "think") {
      send({ reasoning_content: "Weighing it.\nDecided." });
      send({ content: "Answer." });
    } else if (ask === "slow") {
      for (let i = 0; i < 400 && !res.destroyed; i++) {
        send({ content: `word${i} ` });
        await sleep(10);
      }
    } else send({ content: `You said: ${ask}` });
    send({}, finish);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
};
