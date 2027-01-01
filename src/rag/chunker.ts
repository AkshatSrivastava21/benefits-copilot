export interface Chunk {
  section: string;
  content: string;
}

/**
 * Splits a Markdown document into passages: one section per heading, and sections longer than
 * maxChars split on sentence boundaries with a small overlap so no rule is cut off from its context.
 */
export function chunkMarkdown(markdown: string, maxChars = 700, overlapChars = 120): Chunk[] {
  const sections: Array<{ title: string; lines: string[] }> = [];
  let current = { title: 'Overview', lines: [] as string[] };
  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.match(/^#{1,3}\s+(.+?)\s*$/);
    if (heading) {
      if (current.lines.join('').trim()) sections.push(current);
      current = { title: heading[1], lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.join('').trim()) sections.push(current);

  const chunks: Chunk[] = [];
  for (const section of sections) {
    const text = section.lines.join(' ').replace(/\s+/g, ' ').trim();
    for (const piece of splitText(text, maxChars, overlapChars)) chunks.push({ section: section.title, content: piece });
  }
  return chunks;
}

function splitText(text: string, maxChars: number, overlapChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const sentences = text.match(/[^.!?]+[.!?]+(\s+|$)|[^.!?]+$/g) ?? [text];
  const pieces: string[] = [];
  let buffer = '';
  for (const sentence of sentences) {
    if (buffer && (buffer + sentence).length > maxChars) {
      pieces.push(buffer.trim());
      const tail = buffer.slice(-overlapChars);
      buffer = tail.slice(tail.indexOf(' ') + 1);
    }
    buffer += sentence;
  }
  if (buffer.trim()) pieces.push(buffer.trim());
  return pieces;
}
