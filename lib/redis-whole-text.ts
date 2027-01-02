/**
 * A Lua function for the scripts that decode a kept JSON holding somebody's own words. A text cut in the middle of an
 * emoji ends in half of it, which JSON.stringify keeps as an escape (backslash, "ud83d") that Redis's cjson refuses, so
 * the whole record read as broken: a comment or an answer its own writer asked to delete stayed. The escape is read as
 * U+FFFD, as STORE_FOR_HIT does (lib/store.ts); the kept text itself is never changed. `whole(raw)` answers the text to
 * decode. One escape is taken at a time, a pair of backslashes as one, so the time grows with the text and no more: a
 * pattern that begins with a run of them tries it again from each one, and a visitor's text of nothing else held the
 * database up. No backslash is written here, so the scripts stay readable by the checks that take them from the source.
 */
export const WHOLE_TEXT_LUA = `local function whole(raw)
  local bs = string.char(92)
  return (string.gsub(raw, bs .. "(.[dD]?[89a-fA-F]?%x?%x?)", function(e)
    if #e == 5 and string.sub(e, 1, 1) == "u" then return bs .. "ufffd" end
    return nil
  end))
end`;
