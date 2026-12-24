const NEWLINE = 0x0a
const CARRIAGE_RETURN = 0x0d
const GREATER_THAN = 0x3e
const SPACE = 0x20
const TAB = 0x09

// bytes at the end of a line that samtools does not count as bases
const isTrailingBlank = (byte: number) =>
  byte === SPACE || byte === TAB || byte === CARRIAGE_RETURN

interface FastaRecord {
  name: string
  /** byte offset of the first base */
  offset: number
  /** bases seen so far */
  length: number
  /** bases on the record's first sequence line, 0 until there is one */
  lineBases: number
  /** bytes on the record's first sequence line, including the newline */
  lineBytes: number
  /** set once a short or blank line ends the sequence, thrown if more follows */
  errorIfMoreBases?: string
}

const widthError = (line: number) =>
  `Not all lines in file have same width, please check your FASTA file line ${line}`

function formatEntry(r: FastaRecord) {
  return `${r.name}\t${r.length}\t${r.offset}\t${r.lineBases}\t${r.lineBytes}\n`
}

/**
 * Transform stream that generates FAI index entries from FASTA input.
 * FAI format: refName \t length \t offset \t lineBases \t lineBytes
 *
 * Scans the raw bytes instead of decoding the file to text: a FAI records byte
 * offsets, and only header lines ever need decoding. Nothing longer than one
 * header is ever buffered, so single-line-per-sequence FASTAs stream fine.
 */
export class FastaIndexTransform extends TransformStream<Uint8Array, string> {
  constructor() {
    // only ever fed header lines, and flushed at the end of each one
    const decoder = new TextDecoder()

    let current: FastaRecord | undefined
    const emittedNames = new Set<string>()
    let offset = 0
    let lineNum = 1

    // the line being scanned, which may be split across chunks
    let atLineStart = true
    let isHeader = false
    let headerText = ''
    let lineLen = 0
    let trailingBlanks = 0

    const addSequenceLine = (r: FastaRecord, bases: number, bytes: number) => {
      if (bases === 0) {
        r.errorIfMoreBases ??= `Blank line inside sequence ${r.name}, please check your FASTA file line ${lineNum}`
      } else if (r.errorIfMoreBases !== undefined) {
        throw new Error(r.errorIfMoreBases)
      } else if (r.lineBases === 0) {
        r.lineBases = bases
        r.lineBytes = bytes
      } else if (bases > r.lineBases || bytes > r.lineBytes) {
        throw new Error(widthError(lineNum))
      } else if (bases < r.lineBases || bytes < r.lineBytes) {
        r.errorIfMoreBases = widthError(lineNum)
      }
      r.length += bases
    }

    const emitCurrent = (c: TransformStreamDefaultController<string>) => {
      if (current && !emittedNames.has(current.name)) {
        emittedNames.add(current.name)
        c.enqueue(formatEntry(current))
      }
    }

    const endLine = (c: TransformStreamDefaultController<string>) => {
      const lineBytes = lineLen + 1
      offset += lineBytes
      if (isHeader) {
        emitCurrent(c)
        // the name is the first token after the '>'. ASCII whitespace only, as
        // in samtools: \s would also split on a no-break space
        const header = (headerText + decoder.decode()).slice(1)
        const name = /[^\t\v\f\r ]+/.exec(header)?.[0] ?? ''
        current = { name, offset, length: 0, lineBases: 0, lineBytes: 0 }
      } else {
        const bases = lineLen - trailingBlanks
        if (current) {
          addSequenceLine(current, bases, lineBytes)
        } else if (bases > 0) {
          throw new Error(
            `Sequence found before the first header, please check your FASTA file line ${lineNum}`,
          )
        }
      }
      lineNum++
      atLineStart = true
      isHeader = false
      headerText = ''
      lineLen = 0
      trailingBlanks = 0
    }

    super({
      transform(chunk, c) {
        let i = 0
        while (i < chunk.length) {
          if (atLineStart) {
            isHeader = chunk[i] === GREATER_THAN
            atLineStart = false
          }
          const nl = chunk.indexOf(NEWLINE, i)
          const end = nl === -1 ? chunk.length : nl
          if (end > i) {
            if (isHeader) {
              headerText += decoder.decode(chunk.subarray(i, end), {
                stream: true,
              })
            }
            // only the end of the line is examined: looking at every byte of a
            // long line costs far more than finding its newline
            let last = end
            while (last > i && isTrailingBlank(chunk[last - 1]!)) {
              last--
            }
            trailingBlanks = end - last + (last === i ? trailingBlanks : 0)
            lineLen += end - i
          }
          if (nl === -1) {
            i = chunk.length
          } else {
            endLine(c)
            i = nl + 1
          }
        }
      },
      flush(c) {
        // a final line with no trailing newline still counts
        if (!atLineStart) {
          endLine(c)
        }
        if (current) {
          emitCurrent(c)
        } else {
          throw new Error(
            'No sequences found in file. Ensure that this is a valid FASTA file',
          )
        }
      },
    })
  }
}

export async function generateFastaIndex(
  fileWriteStream: WritableStream<Uint8Array>,
  fileDataStream: ReadableStream<Uint8Array>,
  { signal }: { signal?: AbortSignal } = {},
) {
  await fileDataStream
    .pipeThrough(new FastaIndexTransform())
    .pipeThrough(new TextEncoderStream())
    .pipeTo(fileWriteStream, { signal })
}
