/** Keep custom metadata and instructions, replacing every edited key once.
 * The server reads the LAST value for duplicate keys in a skill header. */
export function normalizeSkillMd(text: string, name: string, description: string, category: string): string {
  const lines = text.trim().split("\n");
  const end = lines[0].startsWith("---")
    ? lines.findIndex((line, i) => i > 0 && line.trim() === "---")
    : -1;
  const extra = end < 0
    ? []
    : lines.slice(1, end).filter((line) => !/^\s*(name|description|category)\s*:/i.test(line));
  const body = end < 0 ? ["", ...lines] : lines.slice(end + 1);

  return ["---", `name: ${name}`, `description: ${description}`, `category: ${category}`, ...extra, "---", ...body].join("\n");
}
