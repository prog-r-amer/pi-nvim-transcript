import { appendFileSync } from "node:fs";

// Two login flows for a provider that exists only to be logged in to.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default (pi: any) => {
  // Things only an extension can do.
  pi.registerCommand("crash", {
    handler: async () => {
      setTimeout(() => {
        throw new Error("boom from a callback");
      });
    },
  });
  pi.registerCommand("ask", {
    handler: async (_args: string, ctx: any) => {
      const yes = await ctx.ui.confirm("Proceed?", "An extension asks.");
      ctx.ui.notify(`answered ${yes}`);
    },
  });

  pi.on("session_shutdown", (event: any, ctx: any) => {
    appendFileSync(`${ctx.cwd}/shutdown.log`, `${event.reason}\n`);
  });

  // An account login: a browser callback that beats the manual code, or a question that is withdrawn.
  const credential = { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 1e9 };
  const resolve = async () => ({ auth: { apiKey: "a" } });
  pi.registerProvider({
    id: "zz-login",
    name: "ZZ Login",
    getModels: () => [],
    stream: () => {},
    streamSimple: () => {},
    auth: {
      oauth: {
        name: "ZZ account",
        async login(io: any) {
          const method = await io.prompt({
            type: "select",
            message: "Pick a method",
            options: [
              { id: "browser", label: "Browser" },
              { id: "withdrawn", label: "Withdrawn" },
            ],
          });
          const withdraw = new AbortController();
          if (method === "browser") {
            io.notify({ type: "auth_url", url: "https://example.invalid/auth" });
            const manual = io.prompt({
              type: "manual_code",
              message: "Paste the code",
              signal: withdraw.signal,
            });
            manual.catch(() => {});
            const code = await Promise.race([manual, sleep(1500).then(() => "callback")]);
            withdraw.abort();
            io.notify({ type: "progress", message: `got ${code}` });
          } else {
            setTimeout(() => withdraw.abort(), 1000);
            await io
              .prompt({
                type: "select",
                message: "Withdrawn question",
                options: [{ id: "x", label: "Never chosen" }],
                signal: withdraw.signal,
              })
              .catch(() => {});
            await sleep(1500);
          }
          return credential;
        },
        refresh: async () => credential,
        toAuth: resolve,
      },
      apiKey: {
        name: "ZZ key",
        async login(io: any) {
          return { type: "api_key", key: await io.prompt({ type: "secret", message: "Your key" }) };
        },
        resolve: async () => undefined,
      },
    },
  });
};
