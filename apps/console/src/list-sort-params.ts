/** Splits a "key:direction" column sort into the API's sort and direction parameters. */
export function sortParameters(sort: string): Record<string, string> {
  const [key, direction] = sort.split(":");
  return direction === "asc" || direction === "desc"
    ? { sort: key!, direction }
    : { sort };
}
