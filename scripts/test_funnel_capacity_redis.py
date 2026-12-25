"""Exercise actual funnel admission Lua against disposable local CI Redis."""
import concurrent.futures
import os
from pathlib import Path
import re
import uuid
from test_form_opportunity_redis import Redis


def main():
    if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
        raise RuntimeError("Run only against dedicated CI Redis on loopback port 16379")
    root = Path(__file__).resolve().parents[1]
    source = (root / "lib/page-funnel-store.ts").read_text(encoding="utf-8")
    match = re.search(r"export const SAVE_PAGE_FUNNEL = `([^`]+)`;", source)
    if not match or "${" in match.group(1):
        raise RuntimeError("Expected static application funnel script")
    import json
    script = match.group(1)
    live_match = re.search(r"export const SAVE_STORE_PAGE_FUNNEL = `([^`]+)`;", source)
    if not live_match or "${" in live_match.group(1):
        raise RuntimeError("Expected static store-live funnel script")
    live_script = live_match.group(1)
    cap = int(re.search(r"export const MAX_PAGE_FUNNELS = (\d+);", (root / "lib/page-funnel.ts").read_text()).group(1))
    prefix = "marktmorgen:integration:funnel:" + uuid.uuid4().hex + ":"
    keys = [prefix + str(i) for i in range(5)]
    redis = Redis()
    def save(client, key, index, slug=None, action="new"):
        identity = str(index).zfill(10)
        body = json.dumps({"id": identity, "slug": slug or "journey-" + str(index)})
        return client.command("EVAL", script, 1, key, identity, body, cap, action)
    def race(key, slug=None):
        def work(index):
            client = Redis()
            try:
                return save(client, key, index, slug)
            finally:
                client.close()
        with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
            return list(pool.map(work, range(64)))
    try:
        assert redis.command("PING") == "PONG"
        assert sum(1 for result in race(keys[0]) if result == 1) == cap
        assert redis.command("HLEN", keys[0]) == cap
        held = redis.command("HKEYS", keys[0])[0]
        assert save(redis, keys[0], int(held), "edited-at-cap", "edit") == 1
        assert redis.command("HLEN", keys[0]) == cap
        print("PASS: concurrent funnel creation respects capacity; edits remain possible")

        assert sum(1 for result in race(keys[1], "launch") if result == 1) == 1
        assert redis.command("HLEN", keys[1]) == 1
        assert save(redis, keys[1], 100, "LAUNCH") == -1
        print("PASS: concurrent creations cannot duplicate a case-insensitive address")

        assert save(redis, keys[2], 1) == 1
        original = redis.command("HGET", keys[2], "0000000001")
        assert save(redis, keys[2], 1, "replace") == -2
        assert redis.command("HGET", keys[2], "0000000001") == original
        redis.command("HDEL", keys[2], "0000000001")
        assert save(redis, keys[2], 1, action="edit") == -2
        assert redis.command("HLEN", keys[2]) == 0
        print("PASS: identity collisions and removed records cannot be overwritten or resurrected")

        redis.command("HSET", keys[3], "corrupt", "not-json")
        assert save(redis, keys[3], 1) == -3
        assert redis.command("HLEN", keys[3]) == 1
        redis.command("SET", keys[4], "wrong-type")
        assert save(redis, keys[4], 1) == -3
        assert redis.command("GET", keys[4]) == "wrong-type"
        print("PASS: malformed records and wrong-type storage refuse without writes")

        # The store-live guard (Codex L-20261120-2144): a store's key, its erasing mark, and a legacy record's statsId.
        hold, live, erasing = prefix + "live-funnels", prefix + "live-store", prefix + "live-erasing"
        keys.extend([hold, live, erasing])
        def save_live(index, field="f1", stats="", ref="store-ref"):
            identity = str(index).zfill(10)
            body = json.dumps({"id": identity, "slug": "live-" + str(index)})
            return redis.command("EVAL", live_script, 3, hold, live, erasing, identity, body, cap, "new", field, stats, ref)
        assert save_live(1) == -4 and redis.command("EXISTS", hold) == 0
        redis.command("SET", live, "store-ref")
        assert save_live(2) == 1 and redis.command("HLEN", hold) == 1
        redis.command("HSET", erasing, "f1", "1")
        assert save_live(3) == -4 and redis.command("HLEN", hold) == 1
        assert save_live(4, field="f2") == 1 and redis.command("HLEN", hold) == 2
        # v2 (store-claim-live:v1): the account moved, so the id key holds another ref; a save under the old one is refused.
        # v3 (Claude 4 3Kc's LOW on #5030): refused with -5 while nothing is being erased (the store is live under its new
        # ref, so the caller gives its room back), and with -4 once its erasing mark is set.
        redis.command("SET", live, "moved-ref")
        assert save_live(8, field="f2") == -5 and redis.command("HLEN", hold) == 2
        assert save_live(7, field="f1") == -4 and redis.command("HLEN", hold) == 2
        assert save_live(9, field="f2", ref="moved-ref") == 1 and redis.command("HLEN", hold) == 3
        print("PASS: a store with an id saves only while its id key holds its own ref and its erasing mark is absent")

        redis.command("DEL", hold)
        redis.command("SET", live, json.dumps({"statsId": "other-stats"}))
        assert save_live(5, field="f2", stats="own-stats") == -4 and redis.command("EXISTS", hold) == 0
        redis.command("SET", live, json.dumps({"statsId": "own-stats"}))
        assert save_live(6, field="f2", stats="own-stats") == 1 and redis.command("HLEN", hold) == 1
        redis.command("SET", live, "not-json")
        assert save_live(7, field="f2", stats="own-stats") == -3 and redis.command("HLEN", hold) == 1
        print("PASS: a store from before ids saves only while the owner's record is still its own")
    finally:
        assert all(key.startswith(prefix) for key in keys)
        redis.command("DEL", *keys)
        redis.close()
    # An answer to the research while its person is being deleted, in the same dedicated service.
    from test_research_answer_redis import main as research_answer
    research_answer()


if __name__ == "__main__":
    main()
