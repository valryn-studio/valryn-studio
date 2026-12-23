import React from "react";

/*
  Markdown as a page to read: headings, paragraphs, lists, quotes, tables, code
  and emphasis. It makes React text nodes only, never HTML, so nothing a file
  says is run. A line break in a paragraph stays a line break, as a script's
  lines are written.
*/

export interface ListItem {
  text: string;
  children: Block[];
}
export type Block =
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "code"; text: string }
  | { kind: "table"; head: string[]; rows: string[][] }
  | { kind: "rule" };

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(?:\s+(.*)|\s*)$/;
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|"));
const indent = (line: string) => /^\s*/.exec(line)![0].replace(/\t/g, "    ").length;

export function parseMarkdown(source: string): Block[] {
  return blocksOf(
    source
      .replace(/\r\n?/g, "\n")
      .replace(/<!--[\s\S]*?-->/g, "")
      .split("\n"),
  );
}

function blocksOf(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let at = 0;
  while (at < lines.length) {
    const line = lines[at];
    if (!line.trim()) {
      at++;
      continue;
    }
    if (FENCE.test(line)) {
      const mark = FENCE.exec(line)![1];
      const body: string[] = [];
      for (at++; at < lines.length && !lines[at].trim().startsWith(mark); at++) body.push(lines[at]);
      at++;
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1].length, text: heading[2] });
      at++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ kind: "rule" });
      at++;
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      for (; at < lines.length && QUOTE.test(lines[at]); at++) body.push(lines[at].replace(QUOTE, ""));
      blocks.push({ kind: "quote", blocks: blocksOf(body) });
      continue;
    }
    if (
      line.includes("|") &&
      at + 1 < lines.length &&
      lines[at + 1].includes("-") &&
      lines[at + 1].includes("|") &&
      DIVIDER.test(lines[at + 1])
    ) {
      const head = cells(line);
      const rows: string[][] = [];
      for (at += 2; at < lines.length && lines[at].includes("|") && lines[at].trim(); at++) rows.push(cells(lines[at]));
      blocks.push({ kind: "table", head, rows });
      continue;
    }
    const first = ITEM.exec(line);
    if (first) {
      const base = indent(line);
      const ordered = /\d/.test(first[2]);
      const items: ListItem[] = [];
      while (at < lines.length) {
        const item = ITEM.exec(lines[at]);
        if (!item || indent(lines[at]) > base + 1 || indent(lines[at]) < base || RULE.test(lines[at]) || /\d/.test(item[2]) !== ordered)
          break;
        const inside = [];
        let text = item[3] ?? "";
        at++;
        // What follows belongs to the item while it is indented under it, or runs on in the same paragraph.
        for (; at < lines.length; at++) {
          const next = lines[at];
          if (!next.trim()) {
            const after = lines.slice(at + 1).find((entry) => entry.trim());
            if (after === undefined || indent(after) <= base + 1) break;
            inside.push("");
          } else if (indent(next) > base + 1) inside.push(next);
          else if (ITEM.test(next) || HEADING.test(next) || RULE.test(next) || QUOTE.test(next) || FENCE.test(next) || inside.length) break;
          else text += `\n${next.trim()}`;
        }
        // An unmarked line straight under the item is more of its own text.
        while (inside.length && inside[0].trim() && !ITEM.test(inside[0]) && !FENCE.test(inside[0]) && !QUOTE.test(inside[0]))
          text += `\n${inside.shift()!.trim()}`;
        const depth = Math.min(...inside.filter((entry) => entry.trim()).map(indent));
        items.push({
          text,
          children: inside.length ? blocksOf(inside.map((entry) => entry.slice(Math.min(/^\s*/.exec(entry)![0].length, depth)))) : [],
        });
        while (
          at < lines.length &&
          !lines[at].trim() &&
          lines
            .slice(at)
            .find((entry) => entry.trim())
            ?.match(ITEM)
        )
          at++;
      }
      blocks.push({ kind: "list", ordered, start: ordered ? parseInt(first[2], 10) : 1, items });
      continue;
    }
    const body: string[] = [];
    for (; at < lines.length && lines[at].trim(); at++) {
      if (
        body.length &&
        (HEADING.test(lines[at]) || RULE.test(lines[at]) || QUOTE.test(lines[at]) || FENCE.test(lines[at]) || ITEM.test(lines[at]))
      )
        break;
      body.push(lines[at].trim());
    }
    blocks.push({ kind: "paragraph", text: body.join("\n") });
  }
  return blocks;
}

const INLINE =
  /\\([\\`*_{}[\]()#+\-.!~|>])|(`+)([\s\S]+?)\2(?!`)|!\[([^\]]*)\]\([^)]*\)|\[([^\]]+)\]\(([^)\s]+)[^)]*\)|<(https?:\/\/[^>\s]+)>|(\*\*|__)(?=\S)([\s\S]+?\S|\S)\8|~~(?=\S)([\s\S]+?)~~|\*(?=[^\s*])([^*]*[^\s*]|[^\s*])\*(?!\*)|(?<![\p{L}\p{N}_])_(?=[^\s_])([^_]*[^\s_]|[^\s_])_(?![\p{L}\p{N}_])/u;

/** The text of a line with its emphasis marks taken off. */
export function plainText(text: string): string {
  return text
    .replace(/(\*\*|__|~~|`+)/g, "")
    .replace(/(^|\s)[*_](?=\S)|(?<=\S)[*_](?=\s|$)/g, "$1")
    .trim();
}

export function Inline({ text }: { text: string }): React.ReactElement {
  const parts: React.ReactNode[] = [];
  let rest = text;
  while (rest) {
    const found = INLINE.exec(rest);
    if (!found) {
      parts.push(rest);
      break;
    }
    if (found.index) parts.push(rest.slice(0, found.index));
    const key = parts.length;
    const link = found[6] ?? found[7];
    if (found[1] !== undefined) parts.push(found[1]);
    else if (found[3] !== undefined)
      parts.push(
        <code key={key} className="rounded bg-surface-2 px-1 font-mono text-sm">
          {found[3]}
        </code>,
      );
    else if (found[4] !== undefined) parts.push(found[4]);
    else if (link !== undefined) {
      const label = found[5] !== undefined ? <Inline text={found[5]} /> : link;
      parts.push(
        /^https?:\/\//i.test(link) ? (
          <a key={key} href={link} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-accent">
            {label}
          </a>
        ) : (
          <React.Fragment key={key}>{label}</React.Fragment>
        ),
      );
    } else if (found[9] !== undefined)
      parts.push(
        <strong key={key} className="font-semibold text-ink">
          <Inline text={found[9]} />
        </strong>,
      );
    else if (found[10] !== undefined)
      parts.push(
        <s key={key}>
          <Inline text={found[10]} />
        </s>,
      );
    else
      parts.push(
        <em key={key}>
          <Inline text={found[11] ?? found[12]} />
        </em>,
      );
    rest = rest.slice(found.index + found[0].length);
  }
  return <>{parts}</>;
}

const HEADINGS = [
  "mt-2 text-2xl font-light text-ink",
  "mt-8 text-lg font-medium text-ink",
  "mt-6 text-base font-semibold text-ink",
  "mt-5 text-base font-medium text-ink-dim",
];

/** `item` may draw a line of a list, or a heading, its own way; null leaves it as it is. */
export function Markdown({ text, item }: { text: string; item?: (text: string) => React.ReactNode | null }) {
  return (
    <div className="flex flex-col gap-4 text-base leading-relaxed text-ink">
      {parseMarkdown(text).map((block, index) => (
        <BlockView key={index} block={block} item={item} />
      ))}
    </div>
  );
}

function BlockView({ block, item }: { block: Block; item?: (text: string) => React.ReactNode | null }) {
  if (block.kind === "heading") {
    const own = item?.(block.text);
    if (own) return <>{own}</>;
    const Tag = `h${Math.min(6, block.level + 2)}` as "h3";
    return (
      <Tag className={`${HEADINGS[Math.min(block.level, HEADINGS.length) - 1]} first:mt-0`}>
        <Inline text={block.text} />
      </Tag>
    );
  }
  if (block.kind === "paragraph")
    return (
      <p className="whitespace-pre-line break-words">
        <Inline text={block.text} />
      </p>
    );
  if (block.kind === "rule") return <hr className="border-hairline" />;
  if (block.kind === "code") return <pre className="overflow-x-auto rounded-block bg-surface-2 p-4 font-mono text-sm">{block.text}</pre>;
  if (block.kind === "quote")
    return (
      <blockquote className="flex flex-col gap-3 border-l-2 border-hairline pl-4 text-ink-dim">
        {block.blocks.map((entry, index) => (
          <BlockView key={index} block={entry} item={item} />
        ))}
      </blockquote>
    );
  if (block.kind === "table")
    return (
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr>
              {block.head.map((cell, index) => (
                <th key={index} className="border-b border-hairline py-1.5 pr-4 text-left font-medium text-ink-dim">
                  <Inline text={cell} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, index) => (
              <tr key={index}>
                {row.map((cell, column) => (
                  <td key={column} className="border-b border-hairline py-1.5 pr-4 align-top">
                    <Inline text={cell} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  const List = block.ordered ? "ol" : "ul";
  return (
    <List
      start={block.ordered ? block.start : undefined}
      className={`flex flex-col gap-2 ${block.ordered ? "list-decimal pl-6" : "list-disc pl-5"} marker:text-ink-faint`}
    >
      {block.items.map((entry, index) => {
        const own = item?.(entry.text);
        return (
          <li key={index} className={own ? (block.ordered ? "-ml-6 list-none" : "-ml-5 list-none") : "whitespace-pre-line break-words"}>
            {own ?? <Inline text={entry.text} />}
            {entry.children.length > 0 && (
              <div className={`mt-2 flex flex-col gap-2 whitespace-normal ${own ? "pl-5" : ""}`}>
                {entry.children.map((child, childIndex) => (
                  <BlockView key={childIndex} block={child} item={item} />
                ))}
              </div>
            )}
          </li>
        );
      })}
    </List>
  );
}
