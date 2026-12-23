/**
 * The three scripts that write a community message, or a member's device, only while nobody in it was just deleted
 * (#4670, #4672, #4666; lib/community-chat.ts CHAT_SAY_UNLESS_ERASED, lib/community-dm.ts DM_SEND_UNLESS_ERASED,
 * lib/community-push.ts DEVICE_KEEP_UNLESS_ERASED) answer the same, and leave
 * the same behind, on the stand-in every other test runs (lib/redis-memory.ts) as on Redis itself.
 *
 * With REDIS_ARITY_SERVER naming a Redis 7 server binary, the same cases run on a private one (a Unix socket, which the
 * server takes away as it stops, and no TCP port). Prints are set from that server's own clock.
 */
import { spawn } from "node:child_process";
import { type Socket, createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAT_SAY_UNLESS_ERASED } from "@/lib/community-chat";
import { DM_SEND_UNLESS_ERASED } from "@/lib/community-dm";
import { DEVICE_KEEP_UNLESS_ERASED } from "@/lib/community-push";
import { MemoryRedis } from "@/lib/redis-memory";
import { done, is, part } from "./check";

type Arg = string | number;
type Run = (command: Arg[]) => Promise<unknown>;

/** One reply of a RESP2 stream, and where the next begins; null while it is not whole yet. */
function reply(raw: string, at = 0): { value: unknown; end: number } | null {
  const line = raw.indexOf("\r\n", at);
  if (line < 0) return null;
  const text = raw.slice(at + 1, line);
  const end = line + 2;
  if (raw[at] === "+") return { value: text, end };
  if (raw[at] === "-") return { value: "error", end };
  if (raw[at] === ":") return { value: Number(text), end };
  const count = Number(text);
  if (count < 0) return { value: null, end };
  if (raw[at] === "$") return raw.length < end + count + 2 ? null : { value: raw.slice(end, end + count), end: end + count + 2 };
  const values: unknown[] = [];
  let next = end;
  for (let i = 0; i < count; i += 1) {
    const one = reply(raw, next);
    if (!one) return null;
    values.push(one.value);
    next = one.end;
  }
  return { value: values, end: next };
}

async function realRedis(binary: string): Promise<{ run: Run; stop: () => Promise<void> }> {
  const path = join(tmpdir(), `say-${process.pid}.sock`);
  const server = spawn(binary, ["--port", "0", "--unixsocket", path, "--save", "", "--appendonly", "no"], { stdio: "ignore" });
  const ended = new Promise<void>((settle) => server.once("exit", () => settle()));
  let socket: Socket | null = null;
  for (let tries = 0; !socket && tries < 100; tries += 1) {
    socket = await new Promise<Socket | null>((settle) => {
      const made = createConnection(path, () => settle(made));
      made.on("error", () => settle(null));
    });
    if (!socket) await new Promise((wait) => setTimeout(wait, 50));
  }
  if (!socket) {
    server.kill();
    throw new Error("the private redis-server did not start");
  }
  const open = socket.setEncoding("latin1");
  return {
    run: (command) =>
      new Promise((settle) => {
        let raw = "";
        const read = (chunk: string) => {
          raw += chunk;
          const whole = reply(raw);
          if (!whole) return;
          open.off("data", read);
          settle(whole.value);
        };
        open.on("data", read);
        open.write(`*${command.length}\r\n${command.map((value) => `$${Buffer.byteLength(String(value))}\r\n${value}\r\n`).join("")}`);
      }),
    stop: async () => {
      open.destroy();
      server.kill();
      await ended;
    },
  };
}

const WINDOW = 900;
/** Each case: how long ago each print was made (or its text), and what the script answers for the room and in private. */
const CASES: { name: string; ana?: number | string; bo?: number | string; chat: number[]; dm: number[] }[] = [
  { name: "nobody was ever deleted", chat: [1, 0], dm: [1] },
  { name: "the writer was deleted now", ana: 0, chat: [-1], dm: [-1, 1] },
  { name: "the writer was deleted inside the window", ana: WINDOW - 30, chat: [-1], dm: [-1, 1] },
  { name: "the writer was deleted before it, and joined again", ana: WINDOW + 30, chat: [1, 0], dm: [1] },
  { name: "the reader was deleted now", bo: 0, chat: [1, 0], dm: [-1, 2] },
  { name: "the writer long ago, the reader now", ana: WINDOW + 30, bo: 0, chat: [1, 0], dm: [-1, 2] },
  { name: "both long ago", ana: WINDOW + 30, bo: WINDOW + 60, chat: [1, 0], dm: [1] },
  { name: "the writer's print is not whole seconds", ana: "soon", chat: [-2], dm: [-2] },
  { name: "the writer's print is a fraction", ana: "1.5", chat: [-2], dm: [-2] },
  { name: "the writer's print is empty", ana: "", chat: [-2], dm: [-2] },
  { name: "the reader's print is not whole seconds", bo: "-1", chat: [1, 0], dm: [-2] },
];

async function cases(where: string, run: Run): Promise<void> {
  const state = async () =>
    JSON.stringify(
      [
        await run(["ZRANGE", "room", 0, -1]),
        await run(["LRANGE", "talk", 0, -1]),
        await run(["ZRANGE", "from", 0, -1, "WITHSCORES"]),
        await run(["ZRANGE", "to", 0, -1, "WITHSCORES"]),
        await run(["HGETALL", "read"]),
        ...((await run(["EXISTS", "devices"])) ? [await run(["HGETALL", "devices"])] : []),
      ],
      (_, value) => (typeof value === "number" ? String(value) : value),
    );
  const chat = (n = 7) => run(["EVAL", CHAT_SAY_UNLESS_ERASED, 2, "room", "prints", "ana", WINDOW, n, `m${n}`, 2]);
  const dm = (mode: "ask" | "inbox", at: number, ...people: string[]) =>
    run(["EVAL", DM_SEND_UNLESS_ERASED, 5, "talk", "from", "to", "read", "prints", WINDOW, `d${at}`, 2, at, "ana.bo", mode, "ana", ...people]);

  const device = (value = "one") => run(["EVAL", DEVICE_KEEP_UNLESS_ERASED, 2, "devices", "prints", "ana", WINDOW, "https://push.example/1", value]);

  part(`${where}: what each print answers, and what is written`);
  for (const one of CASES) {
    await run(["FLUSHALL"]);
    const now = Number(((await run(["TIME"])) as unknown[])[0]);
    for (const who of ["ana", "bo"] as const) {
      const print = one[who];
      if (print !== undefined) await run(["HSET", "prints", who, typeof print === "number" ? now - print : print]);
    }
    const before = await state();
    is(`${one.name}: the room`, await chat(), one.chat);
    is(`${one.name}: the room is written only then`, (await state()) !== before, one.chat[0] === 1);
    const between = await state();
    is(`${one.name}: in private`, await dm("inbox", 50, "ana", "bo"), one.dm);
    is(`${one.name}: the conversation is written only then`, (await state()) !== between, one.dm[0] === 1);
    const last = await state();
    is(`${one.name}: the device`, await device(), one.chat[0]);
    is(`${one.name}: the device is written only then`, (await state()) !== last, one.chat[0] === 1);
  }

  part(`${where}: the writes themselves`);
  await run(["FLUSHALL"]);
  is("the room keeps its last two", [await chat(1), await chat(2), await chat(3), await run(["ZRANGE", "room", 0, -1])], [[1, 0], [1, 0], [1, 1], ["m2", "m3"]]);
  await dm("ask", 50, "ana", "bo");
  await dm("ask", 60, "ana", "bo");
  is("a device kept again is rewritten in its place", [await device(), await device("two"), await run(["HGET", "devices", "https://push.example/1"]), await run(["DEL", "devices"])], [1, 0, "two", 1]);
  is("a request keeps its first place, and the writer's own line moves", await state(),
    JSON.stringify([["m2", "m3"], ["d50", "d60"], ["ana.bo", "60"], ["ana.bo", "50"], ["ana", "60"]]));
  await dm("inbox", 70, "ana");
  is("a message in a conversation moves both lines, and the conversation keeps its last two", await state(),
    JSON.stringify([["m2", "m3"], ["d60", "d70"], ["ana.bo", "70"], ["ana.bo", "70"], ["ana", "70"]]));
}

async function main(): Promise<void> {
  const memory = new MemoryRedis();
  await cases("The stand-in", async (command) => {
    if (command[0] === "TIME") return [String(Math.floor(Date.now() / 1000)), "0"];
    if (command[0] === "FLUSHALL") return memory.clear();
    return (await memory.pipeline([command]))[0];
  });
  const binary = process.env.REDIS_ARITY_SERVER;
  if (binary) {
    const real = await realRedis(binary);
    try {
      await cases("Redis", real.run);
    } finally {
      await real.stop();
    }
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
