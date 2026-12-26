import { Fragment, memo, type ReactNode } from 'react';

/**
 * A deliberately tiny, safe renderer for assistant text.
 *
 * Genie writes plain text with newlines, bullet or numbered list lines and the
 * occasional **bold**. Everything is turned into React elements: no HTML is
 * ever parsed or injected, so text from a model, a tool result or a
 * restaurant description can only ever show up as text.
 */

type Block =
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'bullets'; items: string[] }
  | { kind: 'numbered'; start: number; items: string[] };

const BULLET = /^\s*[•\-*–]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,3})[.)]\s+(.*)$/;

function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  // The block that the next line may continue; a blank line closes it.
  let current: Block | null = null;

  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      current = null;
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet) {
      const item = bullet[1] ?? '';
      if (current?.kind === 'bullets') {
        current.items.push(item);
      } else {
        current = { kind: 'bullets', items: [item] };
        blocks.push(current);
      }
      continue;
    }
    const numbered = NUMBERED.exec(line);
    if (numbered) {
      const item = numbered[2] ?? '';
      if (current?.kind === 'numbered') {
        current.items.push(item);
      } else {
        current = { kind: 'numbered', start: Number(numbered[1]) || 1, items: [item] };
        blocks.push(current);
      }
      continue;
    }
    if (current?.kind === 'paragraph') {
      current.lines.push(line.trimStart());
    } else {
      current = { kind: 'paragraph', lines: [line.trimStart()] };
      blocks.push(current);
    }
  }
  return blocks;
}

/** Splits "a **b** c" into text and <strong> spans. An unclosed ** (mid-stream) stays as typed. */
function inline(text: string): ReactNode {
  const parts = text.split(/(\*\*[^*\n]+?\*\*)/g);
  if (parts.length === 1) return text;
  return parts.map((part, i) =>
    part.length > 4 && part.startsWith('**') && part.endsWith('**') ? <strong key={i}>{part.slice(2, -2)}</strong> : <Fragment key={i}>{part}</Fragment>,
  );
}

interface Props {
  text: string;
  /** Shows a blinking caret after the last character while the reply is streaming. */
  caret?: boolean;
}

export const RichText = memo(function RichText({ text, caret }: Props) {
  const blocks = parseBlocks(text);
  const tail = caret ? <span className="caret" aria-hidden="true" /> : null;
  if (blocks.length === 0) return tail ? <p className="rich-p">{tail}</p> : null;

  return (
    <>
      {blocks.map((block, index) => {
        const end = index === blocks.length - 1 ? tail : null;
        if (block.kind === 'paragraph') {
          return (
            <p className="rich-p" key={index}>
              {block.lines.map((line, i) => (
                <Fragment key={i}>
                  {i > 0 ? <br /> : null}
                  {inline(line)}
                </Fragment>
              ))}
              {end}
            </p>
          );
        }
        const items = block.items.map((item, i) => (
          <li key={i}>
            {inline(item)}
            {i === block.items.length - 1 ? end : null}
          </li>
        ));
        return block.kind === 'bullets' ? (
          <ul className="rich-list" key={index}>
            {items}
          </ul>
        ) : (
          <ol className="rich-list" start={block.start} key={index}>
            {items}
          </ol>
        );
      })}
    </>
  );
});
