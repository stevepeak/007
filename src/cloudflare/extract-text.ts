import type { BrowserWorker } from '@cloudflare/puppeteer'
import { z } from 'zod'

import type { WfBlobRef } from '../engine/blob-ref'
import { errorMessage } from '../engine/error-message'
import type { ToolRegistryEntry } from '../engine/tool-registry'

import { spillTextIfLarge } from './blob-spill'
import {
  cloudflareVisionRecognizer,
  DEFAULT_VISION_MODEL,
  ocrPdf,
  type OcrRecognize,
} from './extract-text-ocr'

// Re-exported so the public `./cloudflare/extract-text` entry (and `./cloudflare`
// barrel) keeps offering the OCR seam even though it now lives in its own module.
// `PDFJS_VERSION` rides along so a host wiring `getPdfjsBaseUrl` to a
// self-hosted copy can pin the same release the injected script expects.
export {
  cloudflareVisionRecognizer,
  type OcrRecognize,
  PDFJS_VERSION,
} from './extract-text-ocr'

// Cloudflare-native `extract_text` built-in: fetch an uploaded file from R2 and
// return its text. Plain text/markdown passes through; everything else goes
// through Workers AI `toMarkdown`; a scanned PDF (empty text layer) falls back
// to Browser-Rendering page rasterization + a vision OCR pass.
//
// This lives under `./cloudflare` (not the provider-agnostic `./tools`) because
// it touches Worker bindings (R2, Workers AI, Browser Rendering). The one piece
// that legitimately varies per project — the page-image → text vision call — is
// injectable via `getRecognize`; when omitted it defaults to Workers AI vision,
// so a fully-Cloudflare host needs zero extra wiring.
//
// Large-document memory: a big (esp. OCR'd) document can exceed Cloudflare
// Workflows' per-step output size and would bloat the run recorder if returned
// inline. So when the extracted text exceeds `spillThreshold`, the tool writes
// it back to R2 and returns the `text` field as a `WfBlobRef` pointer (with an
// inline preview). Downstream agent/tool nodes rehydrate it transparently via
// the host's `resolveBlobRef` (wire `createR2BlobResolver` in) — graph bindings
// like `ref(extract, 'text')` need no change, and the full text never crosses a
// step boundary. Below the threshold, `text` stays an inline string as before.

// Spill the extracted text to R2 (return a pointer) once it exceeds this many
// bytes. Chosen well under Cloudflare Workflows' per-step output limit so the
// pointer + preview comfortably fit; override via `spillThreshold`.
const DEFAULT_SPILL_THRESHOLD = 128 * 1024
// Characters of the extracted text kept inline on the pointer for traces/UI.
const DEFAULT_PREVIEW_CHARS = 2000
// R2 key prefix for spilled extractions; override via `spillKeyPrefix`.
const DEFAULT_SPILL_PREFIX = 'extracted/'

export const extractTextInputSchema = z.object({
  source: z
    .string()
    .min(1)
    .describe(
      'R2 object key of the uploaded file to extract. To test a local file, put it in the bucket with Wrangler first — get_docs({ topic: "tools" }).',
    ),
  mimeType: z.string().default('').describe('MIME type of the file.'),
  filename: z
    .string()
    .default('document')
    .describe('Original filename — drives passthrough + toMarkdown naming.'),
  forceOcr: z
    .boolean()
    .optional()
    .describe('OCR the PDF even when a text layer is present.'),
})
export type ExtractTextArgs = z.infer<typeof extractTextInputSchema>

export const extractTextOutputSchema = z.object({
  text: z
    .string()
    .describe(
      'The extracted document text. A large document is spilled to storage and this field carries a pointer instead; downstream nodes rehydrate it to the full text automatically.',
    ),
  mode: z
    .enum(['passthrough', 'markdown', 'ocr'])
    .describe('How the text was obtained.'),
  meta: z.object({
    pages: z.number().optional().describe('Page count when OCR ran.'),
    ocr: z.boolean().describe('Whether the OCR fallback was used.'),
    spilled: z
      .boolean()
      .optional()
      .describe(
        'Whether the text was spilled to storage and returned as a pointer.',
      ),
    notes: z.string().optional(),
  }),
})

export type ExtractTextMode = 'passthrough' | 'markdown' | 'ocr'

export type ExtractTextMeta = {
  pages?: number
  ocr: boolean
  spilled?: boolean
  notes?: string
}

// `text` is a plain string for small documents and a `WfBlobRef` pointer for
// large ones (see the spill note at the top). The declared `outputSchema` above
// keeps it typed as a string for the editor's data-mapping UI — downstream nodes
// bind `ref(extract, 'text')` the same way and the engine rehydrates the pointer
// transparently.
export type ExtractTextResult = {
  text: string | WfBlobRef
  mode: ExtractTextMode
  meta: ExtractTextMeta
}

// `toMarkdown` isn't in @cloudflare/workers-types yet — describe the slice we use.
type ToMarkdownAI = {
  toMarkdown(
    files: { name: string; blob: Blob }[],
  ): Promise<{ name: string; data: string }[]>
}

export type CreateExtractTextToolOptions<TDeps> = {
  /** R2 bucket the uploaded bytes live in. */
  getBucket: (deps: TDeps) => R2Bucket
  /** Workers AI binding — used for `toMarkdown` and the default OCR vision. */
  getAI: (deps: TDeps) => Ai
  /**
   * Browser Rendering binding. Provide it to enable scanned-PDF OCR; return
   * `undefined` to skip OCR for this run (e.g. the binding isn't configured).
   */
  getBrowser?: (deps: TDeps) => Fetcher | undefined
  /** Custom page → text recognizer; defaults to Workers AI vision. */
  getRecognize?: (deps: TDeps) => OcrRecognize
  /**
   * URL the OCR page loads PDF.js from — a served copy of the `pdfjs-dist`
   * package root for {@link PDFJS_VERSION}, exposing `legacy/build/` (the two
   * `.min.mjs` bundles), `wasm/` (the JBIG2 / JPEG 2000 / colour-management
   * decoders) and `iccs/`. Defaults to jsDelivr. Hosts extracting privileged
   * documents should point this at their own origin: the script runs in a page
   * holding the document's bytes, and an `import` specifier can't carry an
   * integrity hash.
   */
  getPdfjsBaseUrl?: (deps: TDeps) => string
  /**
   * Rewrite the file's bytes before `toMarkdown` / OCR reads them — e.g. to
   * normalize a format `toMarkdown` reads lossily. Plain text skips it.
   */
  transformBytes?: (
    args: {
      bytes: Uint8Array<ArrayBuffer>
      mimeType: string
      filename: string
    },
    deps: TDeps,
  ) => Promise<Uint8Array<ArrayBuffer>>
  /** Workers AI vision model for the default recognizer. */
  visionModel?: string
  /** Override the registry id (default `extract_text`). */
  id?: string
  /** Inline SVG icon for the tool picker. */
  icon?: string
  /** Lucide icon name + palette color — see `ToolMeta`. */
  iconName?: string
  color?: string
  /**
   * Spill the extracted text to R2 (return a `WfBlobRef` pointer) once it
   * exceeds this many bytes. Default {@link DEFAULT_SPILL_THRESHOLD}. Set to
   * `Infinity` to always return inline text (no spill), or `0` to always spill.
   */
  spillThreshold?: number
  /**
   * R2 bucket the spilled text is written to. Defaults to `getBucket` (the same
   * bucket the source lives in). Wire the matching `createR2BlobResolver` at the
   * same bucket so downstream rehydration reads it back.
   */
  getSpillBucket?: (deps: TDeps) => R2Bucket
  /** Key prefix for spilled objects (default `extracted/`). */
  spillKeyPrefix?: string
  /** Derive the full spill key from the args (overrides `spillKeyPrefix`). */
  spillKey?: (args: ExtractTextArgs, deps: TDeps) => string
  /** Characters of text kept inline on the pointer preview (default 2000). */
  previewChars?: number
}

function isPlainText(mimeType: string, filename: string): boolean {
  const name = filename.toLowerCase()
  return (
    mimeType === 'text/plain' ||
    mimeType === 'text/markdown' ||
    name.endsWith('.txt') ||
    name.endsWith('.md')
  )
}

// toMarkdown opens with a `## Metadata` bullet list of the file's info/XMP
// properties (CreationDate, pdf:producer, xmpmm:documentid, …). That is not
// document content, so it is dropped before the text reaches anyone.
// Removes the block up to the next `##`/`###` heading or EOF.
export function stripMarkdownMetadata(markdown: string): string {
  return markdown.replace(/^## Metadata[\s\S]*?(?=^##|(?![\s\S]))/m, '')
}

// toMarkdown also opens with a `# <filename>` heading it adds itself. The name
// is not document content, so it is dropped too. Only an exact first-line match
// is removed, so a document whose own text starts with an H1 keeps it.
export function stripFilenameHeading(args: {
  markdown: string
  name: string
}): string {
  const heading = `# ${args.name}`
  if (!args.markdown.startsWith(heading)) return args.markdown
  const rest = args.markdown.slice(heading.length)
  if (rest !== '' && !/^\r?\n/.test(rest)) return args.markdown
  return rest.replace(/^\r?\n/, '')
}

// Extracted text can carry NUL bytes (e.g. toMarkdown emits them inside PDF
// image alt text). They carry no content, and LLM providers reject a request
// whose message contains one, so they never leave the tool.
export function stripNullBytes(text: string): string {
  return text.replaceAll('\u0000', '')
}

// Heuristic: is this `toMarkdown` output suspiciously empty for its page count?
// toMarkdown emits a `### Page N` heading per PDF page; a scanned PDF has the
// headings but almost no body text under them.
export function looksLikeScannedPdf(
  markdown: string,
  opts: { minCharsPerPage?: number } = {},
): boolean {
  const minCharsPerPage = opts.minCharsPerPage ?? 40
  const pageHeaders = markdown.match(/^### Page \d+\s*$/gm) ?? []
  if (pageHeaders.length === 0) return false
  const body = stripMarkdownMetadata(markdown)
    .replaceAll(/^### Page \d+\s*$/gm, '')
    .replaceAll(/\s+/g, ' ')
    .trim()
  return body.length < minCharsPerPage * pageHeaders.length
}

async function runToMarkdown(
  ai: Ai,
  name: string,
  blob: Blob,
): Promise<string> {
  const res = await (ai as unknown as ToMarkdownAI).toMarkdown([{ name, blob }])
  return stripFilenameHeading({
    markdown: stripMarkdownMetadata(res[0]?.data ?? ''),
    name,
  })
}

// When the freshly extracted text is larger than the spill threshold, write it
// to R2 and swap the inline string for a `WfBlobRef` pointer; otherwise return
// it unchanged. The byte-threshold write lives in the generic `spillTextIfLarge`
// (blob-spill.ts); this wires it to the tool's per-run bucket/key options.
async function spillIfLarge<TDeps>(
  opts: CreateExtractTextToolOptions<TDeps>,
  deps: TDeps,
  args: ExtractTextArgs,
  result: ExtractTextResult,
): Promise<ExtractTextResult> {
  if (typeof result.text !== 'string') return result
  const spilled = await spillTextIfLarge(result.text, {
    bucket: (opts.getSpillBucket ?? opts.getBucket)(deps),
    key: opts.spillKey
      ? opts.spillKey(args, deps)
      : `${opts.spillKeyPrefix ?? DEFAULT_SPILL_PREFIX}${args.source}.extracted.txt`,
    threshold: opts.spillThreshold ?? DEFAULT_SPILL_THRESHOLD,
    previewChars: opts.previewChars ?? DEFAULT_PREVIEW_CHARS,
  })
  // Below threshold → identity string → nothing changed.
  if (typeof spilled === 'string') return result
  return {
    text: spilled,
    mode: result.mode,
    meta: { ...result.meta, spilled: true },
  }
}

/**
 * Build an `extract_text` registry entry. Register it in a host `toolRegistry`,
 * wiring the accessors to the host's R2 / Workers AI / Browser bindings.
 */
export function createExtractTextTool<TDeps>(
  opts: CreateExtractTextToolOptions<TDeps>,
): ToolRegistryEntry<TDeps> {
  const visionModel = opts.visionModel ?? DEFAULT_VISION_MODEL
  return {
    id: opts.id ?? 'extract_text',
    // Shipped by the SDK — see `ToolMeta.origin`.
    origin: 'sdk',
    name: 'Extract Text',
    description: 'Extract text from an uploaded document.',
    icon: opts.icon,
    iconName: opts.iconName ?? 'ScanText',
    color: opts.color ?? 'amber',
    // Reads the stored bytes and changes no record. The one write — spilling a
    // large result to a key derived from `source` — is a derived artifact that a
    // re-run overwrites with the same content.
    sideEffect: 'read',
    kind: 'function',
    inputSchema: extractTextInputSchema,
    outputSchema: extractTextOutputSchema,
    build: (deps) => {
      return async (rawArgs): Promise<ExtractTextResult> => {
        const args = extractTextInputSchema.parse(rawArgs)
        // Spill any large extraction to R2 and return a pointer instead of the
        // inline text (transparent to downstream nodes).
        const finalize = (r: ExtractTextResult) => {
          const text =
            typeof r.text === 'string' ? stripNullBytes(r.text) : r.text
          return spillIfLarge(opts, deps, args, { ...r, text })
        }
        const obj = await opts.getBucket(deps).get(args.source)
        if (!obj) {
          throw new Error(`extract_text: R2 object not found: ${args.source}`)
        }
        const raw = new Uint8Array(await obj.arrayBuffer())

        if (isPlainText(args.mimeType, args.filename)) {
          return await finalize({
            text: new TextDecoder().decode(raw),
            mode: 'passthrough',
            meta: { ocr: false },
          })
        }

        const bytes = opts.transformBytes
          ? await opts.transformBytes(
              {
                bytes: raw,
                mimeType: args.mimeType,
                filename: args.filename,
              },
              deps,
            )
          : raw

        const ai = opts.getAI(deps)
        const markdown = await runToMarkdown(
          ai,
          args.filename,
          new Blob([bytes], { type: args.mimeType || undefined }),
        )

        const isPdf =
          args.mimeType === 'application/pdf' ||
          args.filename.toLowerCase().endsWith('.pdf')
        const browser = opts.getBrowser?.(deps)
        const wantOcr =
          Boolean(browser) &&
          isPdf &&
          (args.forceOcr === true || looksLikeScannedPdf(markdown))

        if (wantOcr && browser) {
          const recognize = opts.getRecognize
            ? opts.getRecognize(deps)
            : cloudflareVisionRecognizer(ai, visionModel)
          try {
            const { text, pages } = await ocrPdf(
              // The Browser Rendering binding is the object puppeteer
              // launches from, but `BrowserWorker.fetch` is declared as
              // `typeof fetch`, and a host whose program also loads
              // `@types/bun` (for `bun:test`) sees that widened to require
              // Bun's `fetch.preconnect` — which no Workers `Fetcher` carries.
              // Bridged here so every host gets to keep passing its binding.
              // In this package's own program (no bun types) the assertion is
              // a no-op, which is what the lint rule objects to.
              // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- needed only when a host's program also loads @types/bun
              browser as unknown as BrowserWorker,
              bytes,
              recognize,
              { pdfjsBaseUrl: opts.getPdfjsBaseUrl?.(deps) },
            )
            if (text.length > 0) {
              return await finalize({
                text,
                mode: 'ocr',
                meta: { pages, ocr: true },
              })
            }
          } catch (err) {
            // When the text layer is too thin to stand on, OCR was the only
            // route to the document's content: returning the near-empty
            // toMarkdown output would read downstream as a blank document, so
            // the call fails instead. A forced OCR over a usable text layer
            // falls back to that text.
            if (looksLikeScannedPdf(markdown)) {
              throw new Error(
                `extract_text: the PDF has no usable text layer and OCR failed: ${errorMessage(err)}`,
                { cause: err },
              )
            }
            return await finalize({
              text: markdown,
              mode: 'markdown',
              meta: {
                ocr: false,
                notes: `OCR failed: ${errorMessage(err)}`,
              },
            })
          }
        }

        return await finalize({
          text: markdown,
          mode: 'markdown',
          meta: { ocr: false },
        })
      }
    },
  }
}
