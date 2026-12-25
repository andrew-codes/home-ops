// RFC 8785 canonical JSON, limited to what the protocol carries: integers are
// the only numbers, so no floating point formatting rule is needed.
export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json }

export const canonical = (value: Json): string => {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value)
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error("not a safe integer")
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (typeof value !== "object") throw new Error("not a JSON value")
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(",")}}`
}

// JSON.parse keeps the last of two duplicate keys without saying so. Requiring
// the received bytes to be the canonical form refuses duplicates, padding and
// every other second spelling of a message.
export const parseCanonical = (text: string, maxBytes: number): Json => {
  if (Buffer.byteLength(text) > maxBytes) throw new Error("too large")
  const value = JSON.parse(text) as Json
  if (canonical(value) !== text) throw new Error("not canonical")
  return value
}
