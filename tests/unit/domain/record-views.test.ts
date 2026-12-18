import { describe, expect, it } from 'vitest';

import {
  markdownOutline,
  markdownSection,
  sliceForView,
} from '../../../src/domain/record-views.js';

const markdown = [
  'A short fictional introduction.',
  '',
  '# Garden plan',
  'Plant fictional tomatoes.',
  '## Watering',
  'Twice a week.',
  '```',
  '# not a heading inside code',
  '```',
  '### Rain barrels',
  'Two barrels.',
  '#### Deep detail stays content',
  '## Pests',
  'Fictional aphids.',
  '# Kitchen',
  'Fictional recipes.',
].join('\n');

describe('markdown outline and sections', () => {
  it('lists the introduction and level 1 to 3 headings outside code fences', () => {
    const outline = markdownOutline(markdown);

    expect(
      outline.map(({ headingRef, text, level }) => ({
        headingRef,
        text,
        level,
      })),
    ).toEqual([
      { headingRef: 'intro', text: '', level: 0 },
      { headingRef: 'h1', text: 'Garden plan', level: 1 },
      { headingRef: 'h2', text: 'Watering', level: 2 },
      { headingRef: 'h3', text: 'Rain barrels', level: 3 },
      { headingRef: 'h4', text: 'Pests', level: 2 },
      { headingRef: 'h5', text: 'Kitchen', level: 1 },
    ]);
    const watering = outline.find((entry) => entry.headingRef === 'h2');
    expect(watering?.approxChars).toBe(markdownSection(markdown, 'h2')?.length);
  });

  it('returns a section from its heading to the next heading of the same or higher level', () => {
    expect(markdownSection(markdown, 'h2')).toBe(
      [
        '## Watering',
        'Twice a week.',
        '```',
        '# not a heading inside code',
        '```',
        '### Rain barrels',
        'Two barrels.',
        '#### Deep detail stays content',
      ].join('\n'),
    );
    expect(markdownSection(markdown, 'h5')).toBe(
      '# Kitchen\nFictional recipes.',
    );
    expect(markdownSection(markdown, 'intro')).toBe(
      'A short fictional introduction.',
    );
    expect(markdownSection(markdown, 'h9')).toBeUndefined();
  });

  it('has no introduction entry when the text starts with a heading', () => {
    expect(markdownOutline('# Only\ntext')[0]?.headingRef).toBe('h1');
    expect(markdownOutline('plain text, no headings')).toEqual([
      {
        headingRef: 'intro',
        text: '',
        level: 0,
        approxChars: 'plain text, no headings'.length,
      },
    ]);
  });
});

describe('view slicing', () => {
  it('returns everything when under the cap', () => {
    expect(sliceForView('abc', 0, 10)).toEqual({ text: 'abc' });
  });

  it('cuts at the last line break within the cap and points to the rest', () => {
    const text = 'line one\nline two\nline three';
    const first = sliceForView(text, 0, 20);
    expect(first).toEqual({ text: 'line one\nline two', nextOffset: 18 });
    expect(sliceForView(text, 18, 20)).toEqual({ text: 'line three' });
  });

  it('cuts mid-line when a single line exceeds the cap', () => {
    expect(sliceForView('x'.repeat(25), 0, 10)).toEqual({
      text: 'x'.repeat(10),
      nextOffset: 10,
    });
  });

  it('never splits a surrogate pair', () => {
    const text = `${'a'.repeat(9)}😀tail`;
    const first = sliceForView(text, 0, 10);
    expect(first.text).toBe('a'.repeat(9));
    expect(first.nextOffset).toBe(9);
  });

  it('treats an offset past the end as empty', () => {
    expect(sliceForView('abc', 10, 10)).toEqual({ text: '' });
  });
});
