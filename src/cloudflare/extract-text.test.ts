import { describe, expect, test } from 'bun:test'

import {
  createExtractTextTool,
  looksLikeScannedPdf,
  stripFilenameHeading,
  stripMarkdownMetadata,
  stripNullBytes,
} from './extract-text'

// The shape Workers AI `toMarkdown` returns for a PDF.
const PDF_MARKDOWN = `# report.pdf
## Metadata
- PDFFormatVersion=1.7
- CreationDate=D:20260101120000Z
- pdf:producer=Some Producer v10
- xmpmm:documentid=uuid:1234

## Contents
### Page 1
First page body text.
### Page 2
Second page body text.
`

describe('stripMarkdownMetadata', () => {
  test('drops the metadata block and keeps the body', () => {
    const out = stripMarkdownMetadata(PDF_MARKDOWN)
    expect(out).not.toContain('Metadata')
    expect(out).not.toContain('pdf:producer')
    expect(out).not.toContain('CreationDate')
    expect(out).toContain('## Contents')
    expect(out).toContain('First page body text.')
    expect(out).toContain('Second page body text.')
  })

  test('drops a metadata block that runs to EOF', () => {
    expect(
      stripMarkdownMetadata('# a.pdf\n## Metadata\n- Title=x\n').trim(),
    ).toBe('# a.pdf')
  })

  test('leaves markdown without a metadata block unchanged', () => {
    const md = '# a.docx\n\nHello world.\n'
    expect(stripMarkdownMetadata(md)).toBe(md)
  })
})

describe('stripFilenameHeading', () => {
  test('drops the filename heading toMarkdown adds', () => {
    const out = stripFilenameHeading({
      markdown: stripMarkdownMetadata(PDF_MARKDOWN),
      name: 'report.pdf',
    })
    expect(out).not.toContain('report.pdf')
    expect(out.startsWith('## Contents')).toBe(true)
    expect(out).toContain('First page body text.')
  })

  test("keeps a document's own leading H1", () => {
    const md = '# Master Services Agreement\n\nBody.\n'
    expect(stripFilenameHeading({ markdown: md, name: 'msa.docx' })).toBe(md)
  })

  test('does not strip a heading that only starts with the name', () => {
    const md = '# a.docx draft\n\nBody.\n'
    expect(stripFilenameHeading({ markdown: md, name: 'a.docx' })).toBe(md)
  })
})

describe('looksLikeScannedPdf', () => {
  test('metadata alone does not count as body text', () => {
    const scanned = `# s.pdf
## Metadata
- ${'pdf:producer=A very long producer string '.repeat(10)}

## Contents
### Page 1
### Page 2
`
    expect(looksLikeScannedPdf(scanned)).toBe(true)
    expect(looksLikeScannedPdf(PDF_MARKDOWN, { minCharsPerPage: 10 })).toBe(
      false,
    )
  })
})

describe('transformBytes', () => {
  test('toMarkdown reads the transformed bytes; plain text skips it', async () => {
    const files: Record<string, string> = { 'a.bin': 'raw', 'b.txt': 'raw' }
    const bucket = {
      get: async (key: string) => {
        return { arrayBuffer: async () => new TextEncoder().encode(files[key]).buffer }
      },
    }
    const ai = {
      toMarkdown: async (input: { name: string; blob: Blob }[]) => {
        return [{ name: input[0].name, data: await input[0].blob.text() }]
      },
    }
    const run = createExtractTextTool<null>({
      getBucket: () => bucket as unknown as R2Bucket,
      getAI: () => ai as unknown as Ai,
      transformBytes: async () => new TextEncoder().encode('transformed'),
    }).build(null) as (args: unknown) => Promise<unknown>

    const bin = (await run({ source: 'a.bin', filename: 'a.bin' })) as {
      text: string
    }
    expect(bin.text).toBe('transformed')
    const txt = (await run({ source: 'b.txt', filename: 'b.txt' })) as {
      text: string
    }
    expect(txt.text).toBe('raw')
  })
})

describe('stripNullBytes', () => {
  test('removes NUL bytes and keeps everything else', () => {
    expect(stripNullBytes('![logo\u0000]()\nbody\u0000')).toBe('![logo]()\nbody')
  })

  test('the tool output never carries a NUL byte', async () => {
    const run = createExtractTextTool<null>({
      getBucket: () => {
        return {
          get: async () => ({ arrayBuffer: async () => new ArrayBuffer(4) }),
        } as unknown as R2Bucket
      },
      getAI: () => {
        return {
          toMarkdown: async () => {
            return [{ name: 'a.pdf', data: '![logo\u0000]()\nbody text' }]
          },
        } as unknown as Ai
      },
    }).build(null) as (args: unknown) => Promise<{ text: string }>
    const out = await run({ source: 'a.pdf', filename: 'a.pdf' })
    expect(out.text).toBe('![logo]()\nbody text')
  })
})

describe('createExtractTextTool', () => {
  // `run_tool` refuses any tool not tagged `read` without `allowWrite`.
  test('is tagged as a read', () => {
    const entry = createExtractTextTool<null>({
      getBucket: () => ({}) as unknown as R2Bucket,
      getAI: () => ({}) as unknown as Ai,
    })
    expect(entry.sideEffect).toBe('read')
  })
})

describe('OCR failure', () => {
  const build = (markdown: string) => {
    return createExtractTextTool<null>({
      getBucket: () => {
        return {
          get: async () => ({ arrayBuffer: async () => new ArrayBuffer(4) }),
        } as unknown as R2Bucket
      },
      getAI: () => {
        return {
          toMarkdown: async () => [{ name: 'a.pdf', data: markdown }],
        } as unknown as Ai
      },
      // A browser that can't launch, so the OCR fallback throws.
      getBrowser: () => {
        return {
          fetch: () => Promise.reject(new Error('browser unavailable')),
        } as unknown as Fetcher
      },
    }).build(null) as (args: unknown) => Promise<{ text: string }>
  }

  test('fails the call when the text layer is too thin to use', async () => {
    const run = build('## Contents\n### Page 1\n\n### Page 2\n')
    let error: unknown
    try {
      await run({ source: 'a.pdf', mimeType: 'application/pdf', filename: 'a.pdf' })
    } catch (err) {
      error = err
    }
    expect(String(error)).toContain('no usable text layer and OCR failed')
  })

  test('a forced OCR falls back to a usable text layer', async () => {
    const body = 'This agreement is made between the parties named below. '
    const run = build(`## Contents\n### Page 1\n${body}\n### Page 2\n${body}\n`)
    const out = await run({
      source: 'a.pdf',
      mimeType: 'application/pdf',
      filename: 'a.pdf',
      forceOcr: true,
    })
    expect(out.text).toContain('This agreement is made')
  })
})
