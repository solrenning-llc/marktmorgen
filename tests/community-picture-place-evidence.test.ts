import { TAKE_PLACE, TOOK_SECONDS, UNDO_PLACE, takePicturePlace } from "@/lib/community-files";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const PATH = `community/${"a".repeat(24)}/picture.webp`;
const original: typeof redis.pipeline = redis.pipeline.bind(redis);

async function take(replies: unknown[][], limit = 3): Promise<{ opened: boolean; commands: (string | number)[][] }> {
  const commands: (string | number)[][] = [];
  redis.pipeline = (async (batch) => {
    commands.push(...batch);
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected picture count command");
    return reply;
  }) as typeof redis.pipeline;
  try {
    return { opened: await takePicturePlace(PATH, limit), commands };
  } finally {
    redis.pipeline = original;
  }
}

async function main(): Promise<void> {
  // Since #4020 the take is one step (TAKE_PLACE) answering 1 taken or 0 not, and a reply not known is undone only by
  // UNDO_PLACE, which gives a place back only if the take's own mark shows it landed (never a plain DECR).
  const COUNT = `nl:cimg:n:${"a".repeat(24)}`;
  const shape = (commands: (string | number)[][]) => commands.map((c) => [c[0], c[1] === TAKE_PLACE ? "TAKE_PLACE" : c[1] === UNDO_PLACE ? "UNDO_PLACE" : c[1], c[3]]);
  part("Only an exact reply of the take opens the upload door");
  const first = await take([[1]]);
  is("a confirmed place opens, in one step", [first.opened, shape(first.commands)], [true, [["EVAL", "TAKE_PLACE", COUNT]]]);
  is("with its limit and its mark's hour", first.commands[0].slice(5), [3, TOOK_SECONDS]);
  for (const [name, reply] of [
    ["missing", []],
    ["extra", [1, 0]],
    ["null", [null]],
    ["boolean", [false]],
    ["Redis text instead of integer", ["1"]],
    ["two", [2]],
    ["negative", [-1]],
    ["fractional", [1.5]],
    ["unsafe", [Number.MAX_SAFE_INTEGER + 1]],
  ] as const) {
    const result = await take([reply as unknown as unknown[], [0]]);
    is(`${name} take evidence keeps the door closed`, result.opened, false);
    is(`${name} take evidence is undone only through its mark, never a plain DECR`, shape(result.commands), [["EVAL", "TAKE_PLACE", COUNT], ["EVAL", "UNDO_PLACE", COUNT]]);
  }

  const inherited = Array(1) as unknown[];
  const inheritedPrototype = Object.create(Array.prototype) as Record<string, unknown>;
  inheritedPrototype[0] = 1;
  Object.setPrototypeOf(inherited, inheritedPrototype);
  is("an inherited slot cannot open the door", (await take([inherited])).opened, false);

  let getterReads = 0;
  const accessor = Array(1) as unknown[];
  Object.defineProperty(accessor, "0", {
    get() {
      getterReads += 1;
      return 1;
    },
    enumerable: true,
  });
  is("an accessor slot cannot open the door", (await take([accessor])).opened, false);
  is("validation does not execute the accessor", getterReads, 0);

  const inheritedDescriptorValue = Object.getOwnPropertyDescriptor(Object.prototype, "value");
  const pollutedAccessor = Array(1) as unknown[];
  Object.defineProperty(pollutedAccessor, "0", {
    get() {
      getterReads += 1;
      return 1;
    },
    enumerable: true,
  });
  try {
    Object.defineProperty(Object.prototype, "value", { configurable: true, value: 1 });
    is("an inherited descriptor value cannot open the door", (await take([pollutedAccessor])).opened, false);
    is("validation still does not execute the polluted accessor", getterReads, 0);
  } finally {
    if (inheritedDescriptorValue) Object.defineProperty(Object.prototype, "value", inheritedDescriptorValue);
    else delete (Object.prototype as { value?: unknown }).value;
  }

  let proxyPayloadReads = 0;
  const proxy = new Proxy([1], {
    get(target, property, receiver) {
      // Promise resolution probes `then` before the async caller receives the reply.
      if (property !== "then") proxyPayloadReads += 1;
      return Reflect.get(target, property, receiver);
    },
  });
  is("a proxy reply cannot open the door", (await take([proxy])).opened, false);
  is("validation does not read proxy payload fields", proxyPayloadReads, 0);

  const decorated = [1] as unknown[] & { extra?: number };
  decorated.extra = 0;
  is("a decorated reply cannot open the door", (await take([decorated])).opened, false);

  part("A place refused (all taken) is answered 0, undone inside the take");
  const full = await take([[0]]);
  is("refused, and nothing more is sent", [full.opened, shape(full.commands)], [false, [["EVAL", "TAKE_PLACE", COUNT]]]);

  done();
}

void main();
